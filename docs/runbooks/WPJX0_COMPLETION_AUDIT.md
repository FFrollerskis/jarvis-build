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
| (b) ærlighet | `PARTIAL` og `BUILT_*` har eksisterende evidens-stier og en eksisterende teststi; `BUILT_WIRED` har en importør utenfor modulen; ordet `VERIFIED` er forbudt; `absence_terms` er forbudt på `BUILT_*` og påkrevd (1-4) på `NOT_BUILT` og `GATED_BY_PLAN` |
| (c) eier | `owner_component` finnes i programindeksen (JSON lest direkte), eller raden har `owner_gap`; hver `jx.*`-skjerv avhenger av sin basis (`jx_bases`: JX utvider) |
| (d) struktur | `wp` finnes i den kjente WP-lista (18); `GATED_BY_PLAN` og `EXTERNAL` har porter eller eksterne steg; `NOT_TO_BUILD` er nøyaktig de fem NTB-radene og peker på en regel i `single-owner.json` |
| (e) personvern | repoet er offentlig: ingen e-post, telefon, konto, organisasjonsnummer, adresse, URL, IP, slektskapsord, kontroll- eller retningstegn eller hemmeligheter (felles skanner `scanForSecrets`); ord med stor forbokstav må stå i en liste over tekniske termer (ingen navn står i filene) |
| (f) fravær | ingen `absence_terms` finnes i kildefiler under `apps`, `modules`, `packages` og `ops` (utenom `test/`, `fixtures/` og `config/`) |

Grenser (ærlig): (e) er et mønsterfilter, ikke en garanti; en gjennomgang av teksten før commit gjelder fortsatt. (f) matcher identifikatorer som tekst (også i kommentarer), så et term må velges særegent. Statusene beskriver hva koden og testene faktisk dekker, ikke om noe kjører på NAS.

## 4. Single-owner-porten (K4)

`config/continuity/single-owner.json` knytter 13 «ett av hvert»-funksjoner til nøyaktig én eierkomponent: policy og autoritet, connections, tenantmodell, minne, kunnskap, situasjonsmotor, Voice Gateway, Comms Hub, admin-kontrollsenter, selvmodell (EV-1), målhierarki (EV-15), ekspertregime og hendelsestransport. Planen kaller minne og kunnskap ett lag, men repoet har to eiere (`core.memory` og `ua.knowledge`); vakten fører dem som to funksjoner (forslag til beslutning i rapporten). **Eierhull:** målhierarkiet (EV-15) har ingen skjerv; `owner_gap` og forslaget `ev.goal-hierarchy` står i fila (ingen annen plans skjerv er opprettet), og vakten feller når forslaget dukker opp i indeksen uten at hullet er lukket.

Reglene, alle testet med fabrikkerte skjerver som MÅ feile: ingen overlapp mellom `jx.*` og en eier (tabeller, planlagte tabeller, runtime-tabeller, tjenester, kodestier (lik eller nøstet), kontraktfiler, autoritative filer, hendelser); ingen `jx.*`-tabell navngitt `(authority|policy|tenant|credential|connection|memory|voice|dashboard|self_model|goal|capability)_(registry|store|engine)`; ingen `jx.*` av typen `app` eller `service` og ingen compose-tjeneste (NTB-02); handlingsklasse B-D krever aktiveringsporter for skjervens JX-fase; NTB-01..05 har hvert sitt tabellmønster med eksempler som må stemme. Skannerens `*_multi_owner`-regler kjøres kun for eierne og `jx.*` (hele skanneren er ikke strammet).

## 5. Aktiveringsvakten (K6)

Alle JX-flagg matrisen deklarerer (`flags`) står AV til eieren har navngitt en D (PC-1, PC-2). Vakten feller en PÅ-standardverdi i compose (alle `docker-compose*.yml` under `infra/`), `infra/local/service-env.mjs` og `.env.example` (også kommentert eksempel, fordi fila kopieres til `.env`). AV er tom, `off`, `false`, `0`, `no` eller `disabled`; `yes`, `enabled`, `enforce`, `ON` og alt annet regnes som PÅ (strengere enn ordren).

`jxActivationVerdict(fase, portstatus, activation)` (`ops/acceptance/jx-activation.mjs`; ren hjelper, ikke runtime) svarer ALLTID `activation_decision: false`. Selv med alle porter PASS er svaret «klar for eierens D-beslutning (ingenting er aktivert)». En port uten kjent status, med `OPEN`, `FAIL` eller `PASS` med svak evidens står i `missing`. `activation.json` er et FORSLAG: porter per fase (G01-G17, ORL og HF1-DoD-punkter fra D-170) som eieren kan godta eller endre. HF1-DoD-punktene har ingen maskinlesbar status i indeksen og kan derfor aldri bli oppfylt av indeksen alene.

## 6. NAS-baselinen (K7/K8): `ops/acceptance/nas-jx-baseline.sh`

Kjør den ETTER HF1/HF2-porten (`nas-hf1-hf2-gate.sh`), fra repoets rot på NAS, som en bruker med docker-tilgang (for eksempel med `sudo`), og via evidens-opptakeren slik at utdataene blir en evidensfil som kan lenkes til:

```
node ops/acceptance/record-evidence.mjs jx-0-baseline -- ops/acceptance/nas-jx-baseline.sh
JARVIS_ACCEPTANCE_DRY_RUN=1 ops/acceptance/nas-jx-baseline.sh      # kun sjekklisten, ingen docker
```

Evidensen havner i `docs/evidence/<dato>-jx-0-baseline.md` (opptakeren) og i `ops/acceptance/out/nas-jx-baseline-<tid>.md` (git-ignorert). Les evidensfilen før den committes. Kjør aldri scriptet med `bash -x` (det nekter selv, exit 2). Ingenting startes, stoppes eller skrives mot stacken: kun `docker inspect`, `docker compose ps/logs`, `SELECT` i databasen og to `GET` fra api-containeren; `.env` leses aldri, og hver verdi renses mot en lukket liste før den vises (kun antall, tilstandskoder, tall og tjenestenavn fra compose-fila).

| Rad | Måler | Status |
|---|---|---|
| J00 | kodeversjon (gren, sha, rent arbeidstre) | INFO; WARN ved lokale endringer; UNKNOWN uten git |
| J01 | oppetid, omstarter, helse og restart-policy per compose-tjeneste (ettskuddstjenestene telles ikke) | PASS/WARN/FAIL; UNKNOWN uten svar |
| J02 | `/live` og `/ready`: N=20, p50/p95, kun GET, fra api-containeren | INFO; WARN ved feilede kall; FAIL uten ett eneste svar fra `/live` |
| J03 | modell-, verktøy- og jobbvinduer siste 24 t og 7 d (som `slo-source.ts`) | INFO; UNKNOWN ved tom eller ufullstendig måling |
| J04 | kost siste 7 og 30 døgn, øre per formål | INFO; UNKNOWN |
| J05 | påminnelseslignende: oppfølginger (åpne, forfalte, fullførte, avlyste), åpne løkker, møteforpliktelser, V2-push per status | INFO; UNKNOWN. Grunnlaget forpliktelsesmotoren måles mot |
| J06 | CRM-omfang: antall per `business_*`-tabell og endringslogg siste 30 d | INFO; UNKNOWN |
| J07 | voice-gateway og om en benchmark-evidens med minst 100 prøver finnes | PASS kun med slik evidens; WARN under 100; ellers UNKNOWN; FAIL når gatewayen ikke kjører |
| J08 | pgvector, sporing (langfuse), off-site og backup: faktisk RPO-tall (alder på siste sett) og RTO-tall (varighet på restore-verifisering). **Ingen målverdi påstås** (eieren velger RPO/RTO, PC-8) | INFO; WARN/FAIL ved tilstandskoder; UNKNOWN |
| J09 | siste HF1/HF2-gate-evidens (sti og kort hash) | PASS ved høyst 7 døgn; ellers WARN; UNKNOWN ved ulesbar alder |
| J10 | hemmeligheter i loggene (siste 5000 linjer, api og worker; opptakerens `--scan`) | PASS/FAIL med antall per mønster; aldri verdien |

Exit: 0 = ingen FAIL, minst én PASS og ikke flere UNKNOWN enn PASS; 1 = minst én FAIL; 2 = kan ikke kjøre (docker/compose utilgjengelig, ugyldig `JARVIS_ACCEPTANCE_DRY_RUN`, eller kjørt med sporing); 3 = ingen FAIL, men ingen PASS eller flere UNKNOWN enn PASS (kjøringen kan ikke brukes som baseline). Koden er sannheten, og hver gren er testet (`nas-jx-baseline.test.mjs`): 0 krever minst én PASS og UNKNOWN ≤ PASS, så like mange UNKNOWN som PASS er fortsatt exit 0. `INFO` er måleverdier, ikke vurderinger. `WARN` og `UNKNOWN` er IKKE bestått: les radene før noe kalles verifisert. Utgangsverdiene her er det JX-1..JX-8 senere måles mot; de er målinger akkurat nå, ikke mål.

## 7. Verifisering

```
pnpm exec vitest run --maxWorkers=1 modules/core/test/wpjx0-matrix.test.ts modules/core/test/wpjx0-single-owner.test.ts modules/core/test/wpjx0-activation-guard.test.ts
pnpm exec vitest run --maxWorkers=1 ops/acceptance/test/nas-jx-baseline.test.mjs ops/acceptance/test/jx-matrix-report.test.mjs ops/acceptance/test/nas-hf1-hf2-gate.test.mjs ops/acceptance/test/nas-ua0-gate.test.mjs ops/acceptance/test/record-evidence.test.mjs ops/acceptance/test/record-gate-evidence.test.mjs
PROGRAM_INDEX_MODE=enforce pnpm exec vitest run --maxWorkers=1 packages/contracts/test/program-index-repo.test.ts
node --experimental-transform-types packages/contracts/scripts/program-index.ts report        # ingen NYE funn mot main
node --experimental-transform-types packages/contracts/scripts/program-index.ts fingerprint jx.continuity-audit
node ops/acceptance/jx-matrix-report.mjs [--json]                                              # tellinger per fase, status og WP, og låst scope
```

Rapporten skriver ikke delta-prosenter eller tidsanslag (lead setter dem, JX0-05); den viser tallene effort kan re-estimeres fra.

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

## 9. NOT VERIFIED, DEFERRED og BLOCKED_EXTERNAL

- **`NOT VERIFIED`:** hele NAS-baselinen (J00-J10 er kun testet mot en falsk `docker`, en ekte lokal HTTP-tjener og den ekte backup-eksporten); matrisens påstander om `BUILT_*` er et statusbilde av kode og tester, ikke et kjørebevis.
- **`BLOCKED_EXTERNAL` (eier):** å kjøre baselinen på NAS (JX0-05, JX0-06); å navngi en D for aktivering per fase (PC-1, PC-2); å velge RPO/RTO (PC-8); å avgjøre commitment-lagring (PC-3).
- **`DEFERRED`:** navnene på de seks nye `JARVIS_CONTROL_CENTER_*`-flaggene i WP-JX2a (pakken velger dem); en skjerv for EV-15 (hører til HF2); benchmark-evidens for tale (D-30 er ikke kjørt, J07 forblir UNKNOWN); migrasjonsnumre for JX-pakkene (lead tildeler 220-249).
- **Indekshull funnet, ikke rettet** (`report`: 42 funn, nøyaktig de samme som på `main`; pakken legger til ingen nye): `modules/empire` og `modules/expertise` mangler kodestier i en skjerv, 7 tabeller og 10 migrasjoner (MC2, MC1a, MC5a, T1, S1, SHADOW1) har ingen eier, 10 kontraktfingeravtrykk er foreldet og 5 kontraktfiler er uten eier. Disse er andre pakkers skjerver.

## 10. Rollback

Ren sletting, ingen datamigrering: fjern `config/continuity/`, de to nye skjervene (`config/program/components/jx.resilience.json` og `jx.continuity-audit.json`), `pending_work`/`notes`-tilleggene i de fem eksisterende `jx.*`-skjervene, `modules/core/test/wpjx0-*.test.ts`, `modules/core/test/fixtures/wpjx0-*.ts`, `ops/acceptance/{jx-activation,jx-matrix-report}.{mjs,d.mts}`, `ops/acceptance/nas-jx-baseline.sh`, de to testfilene under `ops/acceptance/test/` og dette dokumentet. Ingenting annet leser disse filene.
