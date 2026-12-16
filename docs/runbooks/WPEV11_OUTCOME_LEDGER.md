# WP-EV11: Utfalls- og evidenslageret (beslutning, handling, observasjon, kausalitetsvakt)

**Status (etter del 1): BUILT_UNWIRED og `NOT VERIFIED`.** Lageret er bygd og testet med enhetstester og mot ekte embedded Postgres 16 (runtime-rollen: NOSUPERUSER/NOBYPASSRLS, så RLS, GRANT, FK og triggere gjelder). Ingenting er koblet i `apps/*` ennå:
ingen fil under `apps/*` importerer pakken (flagget `JARVIS_EV_OUTCOME_LEDGER`, rapportseksjonen, den første produsenten og oppbevaringsjobben kommer i del 2, §10). Tabellene er tomme til en skriver kobles. Ingenting er observert på NAS eller live.
Dette er HF2 EV-11 (PCF-2-04 eierskap, PCF-6-10 påstandsvakt).

`CORE_DEPENDENCY_DECISION_REQUIRED=false` (D-64): lageret er `JARVIS_CANONICAL`. Det er Jarvis' egen domenemodell for «hva førte denne beslutningen til». Ingen ekstern leverandør, ingen nettverkstilgang, ingen filtilgang og ingen ny avhengighet:
pakken avhenger kun av `@jarvis/contracts`, `@jarvis/core`, `pg` og `zod`. Vekstmodulens eksperimentregister er en KILDE som en produsent leser og projiserer inn (del 2), aldri stedet utfallene bor.

**Lageret er EVIDENS, aldri myndighet.** Ingenting her gir en rettighet, et budsjett, et autonominivå eller en modellvei. Utfall kan senke tillit (rådgivende), aldri heve den automatisk; `readiness.ts` og `JARVIS_EV_VERIFIED_GATES` er uendret.

## 1. Filene

| Hva | Fil |
| --- | --- |
| Kontrakt (ordforråd, inndata, poster, påstand, porter, eksport, `DENY_ALL_CROSS_SPACE`) | `packages/contracts/src/outcome-ledger.ts` |
| Migrasjon (fire ORG_OWNED-tabeller, CHECK, triggere, RLS, GRANT) | `modules/core/src/db/migrations/285_outcome_ledger.sql` |
| Kausalitets- og påstandsvakt (rene funksjoner) | `modules/outcome-ledger/src/causality.ts` |
| Erfaringshistorikk (rådgivende, rene funksjoner) | `modules/outcome-ledger/src/experience.ts` |
| Personvern: tverr-rom deny-all, `health`/`guest` aldri lærbare, revisjonshjelp | `modules/outcome-ledger/src/privacy.ts` |
| SQL-laget (eneste sted som INSERT/UPDATE-er; `inScope` setter tenant og NØYAKTIG ett rom) | `modules/outcome-ledger/src/store.ts` (intern) |
| Skriveren (`OutcomeRecorder`) og oppbevaringsjobben (`runOutcomeRetention`) | `modules/outcome-ledger/src/recorder.ts`, `retention.ts` via subpath `@jarvis/outcome-ledger/writer` |
| Lese-implementasjon (`PgOutcomeLedgerReader`) | `modules/outcome-ledger/src/reader.ts` |
| Eksport til eier (`exportOutcomeLedger`) | `modules/outcome-ledger/src/export.ts` |
| Oppbevaringens konfigurasjon (`retentionDaysFromEnv`) | `modules/outcome-ledger/src/retention-config.ts` |
| Erasure (rom, tenant, person) | `modules/erasure/src/plan.ts` |
| Tester | `modules/outcome-ledger/test/wpev11-*.test.ts`, `packages/contracts/test/outcome-ledger.test.ts`, `modules/erasure/test/wpev11-outcome-ledger-erasure-db.test.ts` |

Pakken har to innganger: `.` (lese-flaten og de rene funksjonene) og `./writer` (skrive-flaten). Skrive-flaten kan bare importeres av de listede kallerne (importgraf-vakten, §8).

## 2. Modellen

Fire tabeller, alle ORG_OWNED med tenant-RLS og en RESTRICTIVE rom-policy (FORCE RLS), sammensatte fremmednøkler uten kaskade:

- `outcome_ledger_experiments`: designet, registrert FØR utfallet (metode `ab_test`/`holdout`/`control_period`, kontroll- og behandlingsarmer, kontrollandel i basispoeng, `min_sample_per_arm`, primærmetrikk, forventet retning, vindu, `registered_at`, `status`).
- `outcome_ledger_decisions`: beslutningen (domene, `decision_kind`, `strategy_key`, subjekt, risikoklasse, forventet metrikk og retning, valgfritt eksperiment og arm).
- `outcome_ledger_actions`: handlingen som ble utført (status `planned`/`executed`/`skipped`/`failed`, en opak referanse til selve utførelsen).
- `outcome_ledger_observations`: ÉN behandlingsarm mot kontrollen for ett vindu (tellinger/verdier, kilde, tillit, datakvalitet, konfundere, metode); en observasjon kan erstatte en tidligere i SAMME beslutningstre (`supersedes`).

Regler som databasen håndhever (ikke bare koden): ingen fritekst (alle felt har låste formater og enum-er), rommet må være lærbart (`health` og `guest` avvises av CHECK), `recorded_at` settes av DB-klokka (trigger), radene er uforanderlige (OL001; også TRUNCATE), eksperimentstatus går bare fremover og er det eneste som kan endres (OL002 og kolonne-GRANT), armen i en beslutning eller observasjon må høre til eksperimentet og metoden må stemme (OL003),
og en kontrollert metode (`ab_test`/`holdout`) krever eksperiment og arm. Idempotens er `UNIQUE (tenant_id, memory_space_id, idempotency_key)`: nøkkelen er per ROM, så et rom aldri kan avsløre at en nøkkel finnes i et annet (avvik fra ordren, se rapporten). Samme nøkkel og samme innhold gir en idempotent gjentakelse; samme nøkkel og annet innhold gir `idempotency_conflict`.
Id-ene er `oex_`/`odc_`/`oac_`/`oob_` + 32 hex av sha256 over tenant, rom, prefiks og nøkkel (stabile ved gjentakelse). Aktøren (`actor_person_id`) er en person-id eller `system`; `task_id` og `session_id` er rene korrelasjons-id-er UTEN fremmednøkkel.

## 3. Påstandsvakten (PCF-6-10)

Påstanden er UTLEDET ved lesing, aldri lagret og aldri oppgitt av en produsent (`classifyClaim`). Den lagrede `causal_confidence` er et skrivetids-øyeblikksbilde som skriveren selv utleder. Stigen faller bare NED:

1. `improved`/`worsened` gis KUN når alt gjelder: metode `ab_test` eller `holdout`; eksperimentet var forhåndsregistrert (`registered_at` strengt før første målevindu); kontrollarm finnes og n >= `min_sample_per_arm` i BEGGE armer; kilden er `deterministic`; datakvaliteten er `ok`; metrikken støttes (`proportion` eller `mean`); observasjonen er ikke erstattet; eksperimentet er `closed` (fast horisont); og 95 %-intervallet for differansen (behandling minus kontroll) utelukker 0.
2. Intervall som inkluderer 0 gir `no_detectable_change`. `control_period` og `none` gir aldri mer enn `observed_after`. Alt som ikke oppfyller kravene faller til `observed_after` eller `insufficient_evidence`, med en lukket årsak (`OUTCOME_CLAIM_REASONS`).
3. Kausal tillit (`none`/`low`/`medium`/`high`) utledes av de samme faktaene; uten en kontrollert metode er den aldri over `low` (CHECK i databasen).

Estimatoren er en fast Wald-test (samme formel som vekstmodulens `twoProportionTest`, kontrollert i en egen krysstest i del 2), uten korreksjon for flere sammenligninger og uten t-test for små utvalg; se §11.

## 4. Erfaringsmotoren (rådgivende)

`buildTrackRecord` og `trustSignalOf` teller utfall per (domene, `decision_kind`, `strategy_key`): `lower` ved minst én negativ observasjon (en observert `worsened`-påstand eller en verifikator som sa `FAILED`, også uten kontrollert evidens), `review_candidate` bare ved minst tre KONTROLLERTE `improved` og ingen negative, ellers `hold`. Et dårligere utfall kan derfor bare senke tillit, aldri heve budsjett eller rettigheter, og «improved» uten kontroll telles aldri.
Ingen produksjonskode utenfor modulen bruker erfaringsmotoren (en repo-bred vakt med TOM unntaksliste, `wpev11-experience.test.ts`); den er et rapport-/lese-grunnlag for senere arbeid, ikke en beslutningsvei.

## 5. Personvern og sletting

- **Tverr-rom:** deny-all. Hver lesing tar nøyaktig ett (tenant, rom); `CrossSpaceGuard` avslår alltid, også med en policy-unntaksliste (typet til `allowed: false`). En tillatende policy krever en kontraktendring og en eierbeslutning.
- **`health`/`guest`:** aldri lærbare (CHECK, skriver, leser, eksport). Ingen rader, ingen lesing.
- **Hemmelighetsskanner:** `scanStructuredForSecrets` kjøres over HVER rad før lagring og over HVER eksporterte rad (i biter på 200); et funn AVVISER (`secret_detected`), aldri redigering.
- **Eksport:** `exportOutcomeLedger` gir eieren alle fire tabeller for ÉN tenant og ÉT rom (tak 20 000 rader per tabell, ellers `truncated: true`). PARTIAL: funksjon og kontrakt finnes, men ingen rute (§9).
- **Oppbevaring:** `runOutcomeRetention` (standard 365 dager, `JARVIS_EV_OUTCOME_RETENTION_DAYS`, 30 til 3650; en ugyldig verdi gir koden `retention_days_invalid` og skal nekte oppstart når koblingen kommer i del 2). Et beslutningstre slettes når beslutningen og ALLE handlinger og observasjoner i treet er eldre enn grensen (den yngste raden avgjør); et eksperiment når det er eldre enn grensen og ingen beslutning peker på det.
  Biter på 200 beslutninger, hver i sin transaksjon, grensen regnes fra DB-klokka, og hver bit som slettet noe skriver revisjonsraden `outcome_ledger.retention_swept` (kun tall). Kjent og akseptert kant: settes et nytt barn inn mellom utvelgelsen og slettingen av en gammel beslutning, feiler FK-en (`23503`) og HELE bitten for rommet rulles tilbake (`parent_not_found`) og tas på neste kjøring.
- **Erasure (Q-20):** memory_space-, tenant- og person-scope sletter alle fire tabeller INNENFOR rommets RLS-kontekst, barn før foreldre (observasjoner, handlinger, beslutninger, eksperimenter), og forhåndsvisningen er identisk med det som slettes (bevist med `expectedCounts`). Person-scope sletter BESLUTNINGSTREET som en enhet: en beslutning er med når personen er aktør på selve beslutningen, på en handling eller observasjon i treet, eller på eksperimentet beslutningen hører til;
  andre aktørers rader i samme tre følger treet ut (FK-ene uten kaskade og erstatningskjedene tillater ikke en delvis sletting, og et tre uten beslutning eller eksperiment har ingen bevisverdi). Personens egne eksperimenter slettes sist. **conversation-scope røres bevisst IKKE:** `session_id` og `task_id` er korrelasjons-id-er uten innhold og uten fremmednøkkel.
  Lageret står IKKE i `ERASURE_RETAINED` (katalogen over det som består); `ERASURE_CATALOGUE_VERSION` er uendret (1), og det er ingen ny `BASELINE_REASON` i `d395-erasure-coverage.test.ts`.

## 6. Risikoklasse per handling (til senere produsenter)

A-D styrer HVORDAN en handling utføres, aldri OM eieren har kapabiliteten (D-41). Registrering av et eksperiment, en beslutning, en handling eller en observasjon: klasse A, intern, idempotent og bare i modulens egne tabeller. Eksport: lesing for eier (ingen sideeffekt). Oppbevaring: klasse A, en systemoppgave med revisjonsrad, eierens egen konfigurerte grense.
Sletting: den eksisterende erasure-veien (klasse D, uendret). En ny produsent MÅ selv vurdere risikoklassen til handlingen den beskriver (`risk_class` på beslutningen); lageret gir aldri en tillatelse.

## 7. Idempotens, samtidighet og klokker

Samtidige skrivere med samme nøkkel gir én rad og én gjentakelse: UNIQUE-begrensningen er det siste forsvaret, og taperen av kappløpet (SQLSTATE `23505`) slår opp raden på nytt ÉN gang og får da en gjentakelse (samme innhold) eller `idempotency_conflict` (annet innhold). `recorded_at` er DB-tid ved innsetting, ikke commit-rekkefølge; en forbruker av `listByCursor` må være idempotent og kan lese på nytt fra en sikkerhetsmargin.
`registered_at` kan KUN oppgis av kilden `growth_experiment_projector` (en deterministisk produsent som gjengir kildens eget registreringstidspunkt, aldri senere enn `recorded_at`); alle andre får DB-klokka. Å stole på en kildes klokke er en egen åpen risiko (§11).

## 8. Sikkerhetsflater endret (til reviewer)

- **Enkelt-eier (`config/continuity/single-owner.json`):** ny funksjon `outcome_evidence` med eier `ev.outcome-ledger`; `jx.impact-ledger` har `ev.outcome-ledger` som grunnlag. Pinnene (`wpjx0-owner-lib.ts`, `wpjx0-single-owner.test.ts`) er oppdatert bevisst: 13 til 14 funksjoner (ordrens «12 til 13» er antall med eier).
- **Manifest-regel (`config/program/manifest.json`):** `single-outcome-ledger` (navnemønsteret for utfallstabeller har kun `ev.outcome-ledger` som eier); `ci_outcome_evidence` er fjernet fra `ci.experience-ledger` (leser via leseporten).
- **Hemmelighets-sink-baseline (`modules/core/test/fixtures/secret-sink-baseline.json`):** fire verifiserte rader (`store.ts`; eksperimenter har to skrivinger: INSERT og UPDATE av status).
- **Behandlingsoversikt (`docs/security/PROCESSING_INVENTORY.md`):** ny seksjon (d420-vakten).
- **Erasure-planen (`modules/erasure/src/plan.ts`):** fire tabeller i rom-/tenant-scope og i person-scope (beslutningstreet som enhet). d395 og H3-vaktene er grønne UTEN endring.
- **Importgraf-vakten (`wpev11-importgraph.test.ts`):** lese- og skrive-flaten kan bare importeres av listede filer i `apps/api/src`; `modules/{policy,tool-gateway,core,erasure,growth,model-gateway}` og `packages/contracts` importerer aldri pakken; SQL-stier (INSERT/UPDATE kun i `store.ts`, DELETE kun i `retention.ts` og `plan.ts`, TRUNCATE ingen steder); tabellnavn som strengliteral bare i listede filer.
- **Ikke endret:** Policy Gateway, verktøy-gatewayen, `readiness.ts`, `JARVIS_EV_VERIFIED_GATES`, `learning-phases.ts`, `MANIFEST_MINIMUMS`, den frosne gulvregelen.

## 9. Hva er DEFERRED (aldri stille utelatt)

- Produsenter for salg, koding, modeller, stemme og personlige rom (venter på UA-3/4/7 og EV12/EV13); kun vekst-eksperimenter (`ads`) har en produsent (del 2).
- Historikk som input til leseporten (EV2/EV15), effektvisning for JX6b, EX8, projeksjoner for CI1b/CI4 og endring av `learning-phases.ts`.
- HTTP-rute og eier-eksport via grensesnitt (PARTIAL: funksjon og kontrakt finnes).
- Tillatende tverr-rom-policy (L8: deny-all til eieren har besluttet noe annet).
- Oppføring av oppbevaringsjobben i personvernsenterets `RETENTION_JOBS`, utsending av hendelser (ingen ny hendelsestype), holdout-SET i `ev.eval-lab`, regel i den frosne gulvregelen, aktivering på NAS.
- Oppbevaring dekker i del 2 kun forretnings-tenanter.

## 10. Kobling (del 2)

IKKE bygd i del 1: flagget `JARVIS_EV_OUTCOME_LEDGER`, rapportseksjonen i evolusjonsrapporten, den første produsenten (vekst-eksperimenter, kun les fra vekstregisteret), den daglige jobben (projeksjon og oppbevaring), flyt-testen og krysstesten mot vekstmodulens estimator. Programindeksen står som `built_unwired` til del 2 er koblet.

## 11. Tester og NOT VERIFIED

Kommandoer (DB-tester kjøres som en vanlig bruker, ikke root; ingen hele-suite): `npx vitest run modules/outcome-ledger packages/contracts/test/outcome-ledger.test.ts modules/erasure/test/wpev11-outcome-ledger-erasure-db.test.ts`.

`NOT VERIFIED` (ingenting er kjørt mot NAS eller virkelige utfall): ytelse og volum; at estimatoren er den eieren vil ha (Wald, ikke t-test; ingen korreksjon for sekvensiell testing eller flere sammenligninger); at en kildes `registered_at` er til å stole på; at `recorded_at` (DB-tid ved innsetting) holder som markør uten commit-rekkefølge; DPIA-vurdering av utfallsdata; og at retensjonens samtidighetskant (§5) er akseptabel i drift.

## 12. Rollback, drift og eierhandlinger

Del 1 har ingen kjøretidsvirkning: pakken importeres ikke i `apps/*`. Migrasjon 285 er forward-only; tabellene er tomme og kan stå. Eier bestemmer (ikke besluttet): oppbevaringstid (standard 365), om tverr-rom-læring skal være tillatt (nå deny-all), om utfallsdata trenger egen DPIA-linje, og når (og om) lageret aktiveres.
