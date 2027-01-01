# WP-EV11: Utfalls- og evidenslageret (beslutning, handling, observasjon, kausalitetsvakt)

**Status (etter del 2): DORMANT og `NOT VERIFIED`.** Lageret er bygd og koblet i `apps/api` bak flagget `JARVIS_EV_OUTCOME_LEDGER` (AV som standard; kun eksakt `on` slår på). Med flagget AV leses ingenting, ingen jobb registreres (heller ingen rad i `scheduler_state`), rapporten får ingen ekstra seksjon og ingen logglinje skrives: prosessen er identisk med main
(bevist i `apps/api/test/wpev11-flow-db.test.ts`, gruppe A, og for den ekte oppstarten i `apps/api/test/wpev11-boot.test.ts`, §14). Lageret og koblingen er testet med enhetstester, mot ekte embedded Postgres 16 (runtime-rollen: NOSUPERUSER/NOBYPASSRLS, så RLS, GRANT, FK og triggere gjelder) og i en flyttest som kjører den ekte sammensetningen (planlegger, projektor, lager, rapport, sletting). Ingenting er observert på NAS eller live.
Dette er HF2 EV-11 (PCF-2-04 eierskap, PCF-6-10 påstandsvakt).

| Del | Status |
| --- | --- |
| Lager (fire tabeller, migrasjon 285), skriveport, leser, kausalitetsvakt, erfaringsmotor, personvern, eksport, oppbevaring | **BUILT**, testet hermetisk, `NOT VERIFIED` i drift |
| Flagg og oppstartskontroll, rapportseksjonen EV-11, den nattlige jobben, første produsent (vekst-eksperimenter) | **WIRED bak `JARVIS_EV_OUTCOME_LEDGER=on`, DORMANT som standard, `NOT VERIFIED`** |
| Sletting (rom-, tenant- og person-scope i erasure-planen) | **WIRED** (alltid aktiv, uavhengig av flagget) |
| Eierens eksport | **PARTIAL**: funksjon og kontrakt finnes, ingen rute |
| Øvrige produsenter, all læring og autonomi, CI/JX/EX-projeksjoner, tillatende kryss-rom-policy | **DEFERRED** (§13) |

`CORE_DEPENDENCY_DECISION_REQUIRED=false` (D-64): lageret er `JARVIS_CANONICAL`. Det er Jarvis' egen domenemodell for «hva førte denne beslutningen til». Ingen ekstern leverandør, ingen nettverkstilgang, ingen filtilgang og ingen ny avhengighet:
pakken avhenger kun av `@jarvis/contracts`, `@jarvis/core`, `pg` og `zod`. Vekstmodulens eksperimentregister er en KILDE som projektoren leser og projiserer inn, aldri stedet utfallene bor.

**Lageret er EVIDENS, aldri myndighet.** Ingenting her gir en rettighet, et budsjett, et autonominivå eller en modellvei. Utfall kan senke tillit (rådgivende), aldri heve den automatisk; `readiness.ts` og `JARVIS_EV_VERIFIED_GATES` er uendret. Ingenting leser lageret som input til en beslutning, og Policy Gateway og verktøy-gatewayen importerer det aldri (importgraf-vakten, §12).

## 1. Hva er koblet og hva er ikke koblet

| Koblet (kun med flagget `on`, kun i api-prosessen) | Hvor |
| --- | --- |
| Flagget og oppstartskontrollen (ukjent verdi, ugyldig oppbevaring og manglende migrasjon nekter oppstart) | `apps/api/src/outcome-ledger-wiring.ts` (`outcomeLedgerOrExit`), kalt fra `apps/api/src/main.ts` |
| Rapportseksjonen EV-11 i Evolusjonsrapporten (kun tellinger per rom) | `outcomeLedgerSection`, gitt til rapporten som `extraSections` |
| Den nattlige jobben `evolution-outcome-ledger-sweep` (kl. 05, Europe/Oslo): først føring av avgjorte vekst-eksperimenter, så oppbevaring | `DailyScheduler` i `main.ts`, `runSweep` i koblingen |
| Første produsent: avgjorte vekst-eksperimenter inn i lageret (kun lesing fra vekstregisteret) | `apps/api/src/outcome-ledger-projector.ts` |

| IKKE koblet | Merknad |
| --- | --- |
| All læring og autonomi (terskler, budsjetter, autonominivå, modellvei) | lageret er evidens; ingenting aktiverer læring |
| Øvrige produsenter (salg, koding, modeller, stemme, personlige rom) | venter på UA-3/4/7 og EV12/EV13 |
| HTTP-rute og eksport via grensesnitt | PARTIAL: `exportOutcomeLedger` og kontrakten finnes |
| Modellverktøy, ny hendelsestype, endring i Policy Gateway | ingen |
| CI-/JX-/EX-projeksjoner, historikk som input til leseporten | DEFERRED (§13) |
| Tillatende kryss-rom-policy | deny-all inntil eieren har besluttet noe annet |

## 2. Filene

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
| Koblingen: flagg, oppstart, rapportseksjon, jobb | `apps/api/src/outcome-ledger-wiring.ts` |
| Første produsent (vekst-eksperimenter) | `apps/api/src/outcome-ledger-projector.ts` |
| Erasure (rom, tenant, person) | `modules/erasure/src/plan.ts` |
| Tester | `modules/outcome-ledger/test/wpev11-*.test.ts`, `packages/contracts/test/outcome-ledger.test.ts`, `modules/erasure/test/wpev11-outcome-ledger-erasure-db.test.ts`, `apps/api/test/wpev11-*.test.ts` |

Pakken har to innganger: `.` (lese-flaten og de rene funksjonene) og `./writer` (skrive-flaten). Den ENESTE produksjonsfilen utenfor pakken som importerer den er `apps/api/src/outcome-ledger-wiring.ts` (importgraf-vakten, §12); projektoren importerer ikke pakken i det hele tatt (skriveren og leseren injiseres som kontraktporter).

## 3. Modellen

Fire tabeller, alle ORG_OWNED med tenant-RLS og en RESTRICTIVE rom-policy (FORCE RLS), sammensatte fremmednøkler uten kaskade:

- `outcome_ledger_experiments`: designet, registrert FØR utfallet (metode `ab_test`/`holdout`/`control_period`, kontroll- og behandlingsarmer, kontrollandel i basispoeng, `min_sample_per_arm` (minst 30, se §4), primærmetrikk, forventet retning, vindu, `registered_at`, `status`).
- `outcome_ledger_decisions`: beslutningen (domene, `decision_kind`, `strategy_key`, subjekt, risikoklasse, forventet metrikk og retning, valgfritt eksperiment og arm).
- `outcome_ledger_actions`: handlingen som ble utført (status `planned`/`executed`/`skipped`/`failed`, en opak referanse til selve utførelsen).
- `outcome_ledger_observations`: ÉN behandlingsarm mot kontrollen for ett vindu (tellinger/verdier, kilde, tillit, datakvalitet, konfundere, metode); en observasjon kan erstatte en tidligere måling av det samme i SAMME beslutningstre (`supersedes`, regelen står under).

Regler som databasen håndhever (ikke bare koden): ingen fritekst (alle felt har låste formater og enum-er), rommet må være lærbart (`health` og `guest` avvises av CHECK), `recorded_at` settes av DB-klokka (trigger), radene er uforanderlige (OL001; også TRUNCATE), eksperimentstatus går bare fremover og er det eneste som kan endres (OL002 og kolonne-GRANT), armen i en beslutning eller observasjon må høre til eksperimentet og metoden må stemme (OL003),
og en kontrollert metode (`ab_test`/`holdout`) krever eksperiment og arm. Et målevindu er høyst 366 døgn (CHECK på eksperiment og observasjon, og i zod), og en observasjons vindu kan ikke ende etter at raden ble lagret (`window_end <= recorded_at`, så et vindu i fremtiden aldri kan telle som en måling).
Et eksperiment kan bare registreres som `closed` av vekst-projektoren (`source_not_allowed` for alle andre kilder: de går via `running` og tilstandsmaskinen), fordi «lukket» vurderes mot øyeblikket observasjonen ble skrevet (§4). Skriveporten (ikke databasen) binder i tillegg en beslutnings `expected_metric_key` og en observasjons `metric_key` og `metric_kind` til eksperimentets forhåndsregistrerte primærmetrikk (avvik gir `design_invalid`, og vakten gir `metric_not_primary` for en rad som likevel står der);
den samme bindingen som en DB-regel i OL003 er `DEFERRED` (ca. 22 rå skjemasaker bruker en annen metrikk enn eksperimentets og måtte bygges om; porten dekker alle skrivinger via pakken, ikke en direkte SQL-skriver). Idempotens er `UNIQUE (tenant_id, memory_space_id, idempotency_key)`: nøkkelen er per ROM, så et rom aldri kan avsløre at en nøkkel finnes i et annet. Samme nøkkel og samme innhold gir en idempotent gjentakelse; samme nøkkel og annet innhold gir `idempotency_conflict`.
Id-ene er `oex_`/`odc_`/`oac_`/`oob_` + 32 hex av sha256 over tenant, rom, prefiks og nøkkel (stabile ved gjentakelse). Aktøren (`actor_person_id`) er en person-id eller `system`; `task_id` og `session_id` er rene korrelasjons-id-er UTEN fremmednøkkel. Kontrollene `uncontrolled_ck` og `confidence_floor_ck` gir samme radmengde (bevisst dobbeltsikring; definisjonene er pinnet i `wpev11-db-schema.test.ts`).

**Kilden er bundet til skriveren (F-A5, lead-beslutning under D-497, ført i D-547).** `OutcomeRecorder` konstrueres med ÉN kilde (`new OutcomeRecorder(pool, { source })`; en manglende eller ukjent kilde kaster ved oppstart) og avviser hver operasjon der kallerens `ctx.source` er en annen (`source_not_allowed`, revidert): en kaller kan ikke gi seg ut for en annen kilde enn skriveren den fikk.
Bare skriveren bundet til `growth_experiment_projector` kan oppgi `registered_at`, føre et eksperiment som `closed` og skrive maskinavgjort tillit (`deterministic`/`rule`); skriveren bundet til `owner_confirmed_entry` skriver bare `owner_confirmed` med `owner` som verifikator (ellers `source_not_allowed`), og kan derfor aldri gi en påstand over `observed_after` (kilden er ikke deterministisk, §4).
Tolkningen av «smal projektor-port»: ÉN skriver per kilde, ikke et eget grensesnitt. Koblingen konstruerer KUN projektorens skriver (importgraf-vakten fester at den er den eneste produksjonskonstruksjonen, og at den er bundet til projektorens kilde); eierens inngang er `BUILT_UNWIRED` (skriveren finnes og er testet, men ingen produksjonskode konstruerer den).
ÆRLIG GRENSE: en kilde er en prosessintern tillitsgrense, ikke en autentisering: kode i api-prosessen som kan konstruere en skriver bundet til projektorens kilde kan skrive som projektoren (importgrafen og kodegjennomgang er vernet, ikke en kryptografisk bevisbyrde).
Databasen har beltene: `outcome_ledger_stamp()` setter `registered_at` lik `recorded_at` for alle andre kilder enn projektoren (en oppgitt verdi overstyres), `outcome_ledger_experiments_registered_source_ck` avviser en forskjell (også uten triggerne), og `outcome_ledger_observations_owner_source_ck` avviser maskinavgjort tillit fra eierens inngang.
**Tidsgulv og holdout (F-A5).** `registered_at` og `decided_at` kan ikke ligge mer enn 4016 døgn før lagringen (høyeste oppbevaring 3650 pluss høyeste vindu 366; CHECK `registered_floor_ck` og `decided_floor_ck`), og en oppgitt verdi kan i zod ikke være før 2015-01-01 (`time_before_floor`). Et strammere gulv (for eksempel 366 døgn) ville avvist ekte data: vekstregisteret kan avgjøre et utfall lenge etter at planen ble satt, og lageret leser utfall opp til oppbevaringsgrensen.
ÆRLIG GRENSE: gulvet stopper det grove (år 2000), IKKE bakdatering innenfor 4016 døgn; det som hindrer bakdatering er kildebindingen over (bare projektorens skriver kan oppgi `registered_at`; alle andre får DB-klokka). Et `holdout` holder tilbake et mindretall: `control_share_bp` høyst 5000 (zod og CHECK `holdout_share_ck`; `validateDesign` kalles i `registerExperiment`); `ab_test` og `control_period` er uberørt. `assignArm` (tildeling av enheter til armer) er fortsatt `BUILT_UNWIRED`: ingen produksjonskode tildeler enheter via lageret.
**Erstatning (`supersedes`) er en NY MÅLING av det samme (F-A7/L2, lead-beslutning under D-497, ført i D-547).** En observasjon kan bare erstatte en tidligere i SAMME beslutningstre (og dermed samme arm og eksperiment) som har samme metrikk (nøkkel og slag), samme målevindu (START; slutten kan være en senere avlesning), samme målekilde-type og samme skriver (`actor_person_id`).
Regelen står i databasens vakt `outcome_ledger_observations_guard_insert` (OL003, som skriveporten gir som `design_invalid`) og gjelder derfor alle skrivere; en erstattet rad i en annen beslutning gir fortsatt fremmednøkkelens `parent_not_found`. Dermed kan en annen person, en annen metrikk, et annet vindu eller en annen målekilde ikke lenger fjerne en negativ observasjon (`worsened` eller `FAILED`) fra historikken, slik gjennomgangens prober gjorde.
Projektoren velger bare sin EGEN forrige måling av samme arm som mål; en observasjon fra en annen skriver i samme tre (eierens egen) erstattes aldri. VALGT: stramme erstatningen (A) fremfor å la erstattede negative fortsatt telle (B). En ny måling fra samme skriver skal kunne rette en feilmåling og en tidlig avlesning (projektoren erstatter en tidlig, uavgjort observasjon med en senere avgjort), og med B ville én `lower` stå for alltid.
ÆRLIG GRENSE (`PARTIAL`): den samme skriveren kan med en senere måling (andre tall, eller tilstanden `UNKNOWN`) erstatte sin egen negative observasjon; den erstattede raden består uforanderlig i beslutningstreet og i eksporten, men telles ikke lenger. En eier som vil rette en MASKINmåling kan ikke erstatte den (annen skriver og målekilde): eieren fører en egen observasjon, og en overstyrings- eller tilbakekallingsvei er `DEFERRED` (eierpunkt).

## 4. Påstandsvakten (PCF-6-10)

Påstanden er UTLEDET ved lesing, aldri lagret og aldri oppgitt av en produsent (`classifyClaim`). Den lagrede `causal_confidence` er et skrivetids-øyeblikksbilde som skriveren selv utleder. Stigen faller bare NED:

1. `improved`/`worsened` gis KUN når alt gjelder: metode `ab_test` eller `holdout`; eksperimentet var forhåndsregistrert (`registered_at` strengt før første målevindu); kontrollarm finnes og n >= det STRENGESTE av `min_sample_per_arm` og utvalgsgulvet (30 per arm, `OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR`) i BEGGE armer, med minst 5 treff og 5 bom per arm for andeler og en standardfeil over 0 for snitt; kilden er `deterministic`; datakvaliteten er `ok`; metrikken støttes (`proportion` eller `mean`) OG er eksperimentets forhåndsregistrerte primærmetrikk (samme nøkkel og samme slag, ellers `metric_not_primary`: en metrikk valgt etterpå er aldri en kontrollert påstand); observasjonen er ikke erstattet; eksperimentet var `closed` da observasjonen ble SKREVET (fast horisont, vurdert ved skriving: en observasjon skrevet mens eksperimentet kjørte blir aldri en påstand ved at eksperimentet lukkes etterpå, og lukketidspunktet sammenlignes på mikrosekund; en ny observasjon etter lukkingen, som erstatter den første, er veien videre);
   95 %-intervallet for differansen (behandling minus kontroll) utelukker 0; og for andeler utelukker OGSÅ z-testen med felles andel (vekstmodulens `twoProportionTest`) 0. Er de to uenige gir vakten `insufficient_evidence` med årsaken `estimators_disagree`, aldri en retningspåstand.
2. Intervall som inkluderer 0 (og begge estimatorene er enige om det) gir `no_detectable_change`. `control_period` og `none` gir aldri mer enn `observed_after`. Alt som ikke oppfyller kravene faller til `observed_after` eller `insufficient_evidence`, med en lukket årsak (`OUTCOME_CLAIM_REASONS`).
3. Kausal tillit (`none`/`low`/`medium`/`high`) utledes av de samme faktaene; uten en kontrollert metode er den aldri over `low` (CHECK i databasen).

Estimatoren er en fast Wald-test med usammenslått varians og nivå 95 %. Den er kontrollert mot vekstmodulens egen estimator i `apps/api/test/wpev11-growth-crosscheck.test.ts` (samme differanse og samme intervall på et rutenett over utvalg og treff, og mot `evaluateExperiment`).
**Små utvalg (F-A1, lead-beslutning under D-497, ført i D-547).** Utvalgsgulvet (30 per arm: zod, CHECK i migrasjon 285, `validateDesign` på skrivestien og vaktens eget `Math.max`), kravet om 5 treff og 5 bom og kravet om at de to estimatorene er enige fjerner de grove tilfellene (n = 1 til 3, null standardfeil, Wald alene eller samlet varians alene), men gjør IKKE vakten til en eksakt test.
Målt frakoblet av byggeren (`NOT VERIFIED`: et engangsskript utenfor repoet, ingen test som kjøres i CI) og reprodusert av delta-reviewen: over alle treffpar med minst 5 treff og 5 bom i begge armer og utvalg 30, 37, 64 og 100 per arm gir vakten en retningspåstand der Fishers eksakte tosidige p likevel er over 0,05 i omtrent 2,8 % av påstandene (Wald alene: omtrent 3,9 %); ved nøyaktig 30 mot 30 omtrent 14 % (Wald alene: omtrent 16 %);
i et bredere rutenett opp til 1000 per arm omtrent 0,3 %. Disse tre tallene (2,8, 14 og 0,3 %) er ikke feilrater: de er andelen av påstandene med Fisher-p over 0,05 når hvert treffpar teller like mye (uniform opptelling av tellepar, ikke vektet med sannsynligheten under nullhypotesen), og sier ikke hvor ofte vakten gir en falsk påstand (det gjør tabellen under). «Omtrent 1,7 %» fra den første uavhengige gjennomgangen er Wald alene FØR fiksen (før kravet om enige estimatorer), målt på gjennomgangens eget rutenett (30, 50, 100 og 200 per arm); den leverte vakten gir 1,61 % på det samme rutenettet. Et høyere gulv, en eksakt estimator for små utvalg og flerhetskorreksjon er `DEFERRED` (eierpunkt E7); inntil da er en påstand ved små utvalg en antydning, ikke et bevis.
**Type-I-rate (falsk påstand under nullhypotesen, per sammenligning).** Delta-reviewen telte eksakt (binomial opptelling med produksjonens `classifyClaim`, gulv 30, minst 5 treff og 5 bom og enige estimatorer): raten er nær det nominelle for 30 til 1000 per arm (tallene står under tabellen). Under nullhypotesen er treffandelen p lik i begge armer. Tabellen viser ensidig (falsk `improved`, nominelt 2,5 %) / tosidig (falsk `improved` eller `worsened`, nominelt 5 %) i prosent, og i parentes andelen utfall som utvalgsporten stanser (`sample_too_small`):

| n per arm | p 0,02 | p 0,1 | p 0,5 |
| --- | --- | --- | --- |
| 30 | 0 / 0 (100 %) | 0,0002 / 0,0003 (96,9 %) | 2,59 / 5,18 (0,01 %) |
| 50 | 0 / 0 (99,999 %) | 0,023 / 0,046 (67,6 %) | 2,84 / 5,69 (0 %) |
| 100 | 0 / 0 (99,7 %) | 1,66 / 3,33 (4,7 %) | 2,80 / 5,60 (0 %) |
| 1000 | 2,57 / 5,15 (0 %) | 2,49 / 4,99 (0 %) | 2,59 / 5,17 (0 %) |

Over p fra 0,005 til 0,5, 30 til 1000 per arm og ujevne armer lå ensidig 2,49 til 2,86 % mot nominelt 2,5 % og tosidig 4,93 til 5,69 % mot nominelt 5 % (ved 30 mot 5000: 2,86 og 5,48 %). `estimators_disagree` under nullhypotesen: høyst 0,03 % ved like armer, opptil 4,6 % ved ujevne (100 mot 1000, p 0,1). Tallene gjelder ÉN sammenligning og ÉN lesing av andeler (fast utvalg); det er INGEN flerhetskorreksjon (flere sammenligninger gir flere falske påstander totalt). Opptellingen er gjort av reviewen utenfor repoet, og ingen test i repoet kjører den (`NOT VERIFIED` som test). `NOT VERIFIED` (oppgitt av reviewer, ikke simulert): avhengige data, titting og SRM.
**KJENT BEGRENSNING:** analyseenheten er en visning og hver regnes som uavhengig (samme bruker talt flere ganger gir for liten standardfeil); ingen sekvensiell testing, så titting og valgfri stopp er ikke dekket (tabellen gjelder ÉN lesing med fast horisont); ingen SRM-kontroll (§13); og et snitt med liten positiv spredning passerer standardfeil-vakten (kravet er bare en standardfeil over 0; projektoren skriver ingen snitt, så det gjelder bare eierens inngang, `BUILT_UNWIRED`).

Kjente, dokumenterte forskjeller (ikke feil): vekst og lager bruker FORSKJELLIGE estimatorer for avgjørelsen. Vekstmodulen avgjør med en to-utvalgstest med sammenslått varians mot et Bonferroni-justert nivå (alfa delt på antall sammenligninger), mot planens eget `confidence_level` (0,8 til 0,999) og mot en praktisk terskel (`min_effect_pct`).
Lageret påstår fra det usammenslåtte Wald-intervallet og krever i tillegg samme sammenslåtte z-test (`pooledProportionZ`, festet likt vekstens `z` i krysstesten), alltid på 95 %, uten flerhetskorreksjon og uten terskel; ingen sekvensiell testing; ingen t-test for små utvalg. Intervallet (differanse og grenser) er det samme når nivået er det samme; AVGJØRELSEN er det ikke.
Planens `confidence_level` følger IKKE med: et plannivå over 95 % gjør lageret mildere enn vekst og under 95 % strengere. Avviket mellom estimatorene er IKKE begrenset til en smal randsone rundt z = 1,96: krysstesten viser |z| 1,4 til 2,4 på rutenettet av vanlige utvalg (500 til 20 000), men sjeldne hendelser og ubalanserte utvalg gir avvik langt utenfor (z over 3 der vekst er signifikant og Wald-intervallet inkluderer 0, og z rundt 1,0 der det er omvendt).
En tidligere formulering («uenige kun i randsonen») var feil og er fjernet.
**Vekstens dom er en øvre grense (F-A2, lead-beslutning under D-497, ført i D-547).** Fordi estimatorene er ulike, ville vakten alene kunne gitt `improved` for en arm som vekst selv har dømt `no_winner`: Bonferroni med 2 og 4 behandlinger, `min_effect_pct` 10 mot et løft på 3 %, og planens `confidence_level` 0,99 gir alle `no_winner` i vekst og `improved` fra vakten alene (pinnet i `wpev11-growth-crosscheck.test.ts` og `wpev11-projector-db.test.ts`).
Projektoren gir derfor KUN vinnerarmen i en `winner` tilstanden `SUCCESS` (utfallets `winner_variant_id`, lest fra utfallets egen kolonne); alle andre armer, og alle armer ved `no_winner`, er `UNKNOWN`, og vakten sier `insufficient_evidence` med årsaken `outcome_unusable`. Lageret motsier dermed aldri vekstens `no_winner`, og setter aldri `FAILED` på egen hånd.
KJENT KOSTNAD (D-41, `PARTIAL`): fra vekst-produsenten finnes ikke lenger påstandene `no_detectable_change` og `worsened`, og en toer som også er signifikant bedre enn kontrollen får ikke `improved`. En senere forbedring kan avlede tilstanden per arm fra vekstens egen `vs_control` (justert signifikans og praktisk terskel); den er `DEFERRED` til eieren har valgt estimator og flerhetskorreksjon (eierpunkt E7).
Den lagrede `causal_confidence` beskriver DESIGNET (kontrollert, forhåndsregistrert, lukket), ikke resultatet, og kan stå på `high` ved siden av `insufficient_evidence` (`DEFERRED`). En påstand er en statistisk påstand fra en forhåndsregistrert test, aldri en tillatelse.

## 5. Erfaringsmotoren (rådgivende)

`buildTrackRecord` og `trustSignalOf` teller utfall per (domene, `decision_kind`, `strategy_key`): `lower` ved minst én negativ observasjon (en observert `worsened`-påstand eller en verifikator som sa `FAILED`, også uten kontrollert evidens), `review_candidate` bare ved minst tre KONTROLLERTE `improved` fra tre ULIKE eksperimenter og ingen negative, ellers `hold`. Et dårligere utfall kan derfor bare senke tillit, aldri heve budsjett eller rettigheter, og «improved» uten kontroll telles aldri.
UAVHENGIGHET (F-A6): `controlled_improved` er antallet DISTINKTE `experiment_id` med minst ett kontrollert `improved` (observasjonens egen eksperiment-id). Tre duplikater på samme arm, eller tre armer i ett eksperiment, er ÉN evidens og gir `hold`. `observations` og `claims` er fortsatt per observasjon (duplikater skjules ikke), negative observasjoner telles per observasjon, og et kontrollert `improved` uten eksperiment-id (finnes ikke i lageret, men typen tillater det) teller ikke. Ulike eksperiment-ider er et nødvendig, ikke et tilstrekkelig, krav til uavhengighet: to eksperimenter kan teste samme hypotese eller dele publikum, og det vurderer eieren i gjennomgangen, ikke tellingen (`PARTIAL`).
AVKORTING (L-1): `trackRecord` leser de 1000 nyeste beslutningene per strategi (`STRATEGY_DECISION_CAP`; leseren henter 1001 for å se om det finnes flere) og hver av dem med alle observasjoner. Har strategien flere, er `truncated: true` i svaret (påkrevd boolsk felt i `OutcomeTrackRecordSchema`). Da er de eldste beslutningene og observasjonene deres IKKE med i tellingene eller i `trust_signal`: en eldre negativ observasjon kan mangle, så `hold` og `review_candidate` er da ikke et bevis på at ingen negative finnes (signalet kan fortsatt bare senke tillit). Før L-1 stod avkortingen kun i en kommentar og falt stille ut av resultatet.
En forbruker (ingen finnes ennå: `BUILT_UNWIRED`) MÅ lese `truncated` før den bruker signalet. Å holde tilbake `review_candidate` når historikken er avkortet er `DEFERRED` til første forbruker (eierbeslutning); lageret endrer ikke signalet av egen hånd.
Ingen produksjonskode utenfor modulen bruker erfaringsmotoren (en repo-bred vakt med TOM unntaksliste, `wpev11-experience.test.ts`); den er et rapport-/lese-grunnlag for senere arbeid, ikke en beslutningsvei.
WP-EV2: én smal lesing til har en forbruker: `successOutcomeTaskIds` (kun task-id-en til hvert gjeldende `SUCCESS`-utfall i ett rom, én oppføring per utfall, så samme oppgave kan stå flere ganger; høyst 5000, ellers `truncated`) brukes av den utvidede SLO-rapporten til AI-kost per vellykket utfall, bare med `JARVIS_EV_SLO_EXTENDED=on` og lageret på (docs/runbooks/WPEV2_SLO.md).

## 6. Personvern og sletting

- **Tverr-rom:** deny-all. Hver lesing tar nøyaktig ett (tenant, rom); `CrossSpaceGuard` avslår alltid, også med en policy-unntaksliste (typet til `allowed: false`). En tillatende policy krever en kontraktendring og en eierbeslutning.
  Vakten er bygd men ikke koblet (§13) og er herdet mot det som var billig og farlig (L3): svaret fra policyen leses aldri som en tillatelse og vakten VENTER ikke på det (en policy som aldri svarer kan ikke henge den), og et avvist løfte eller en fiendtlig `then` gir ikke et ubehandlet avvik (som avslutter prosessen); formålet (`purpose`) revideres bare som `read`, `aggregate` eller `learn` (alt annet lagres som `unknown`, aldri ordrett); en token-formet `tenant_id` revideres ikke i det hele tatt (som i skriveporten).
- **`health`/`guest`:** aldri lærbare (CHECK, skriver, leser, eksport). Ingen rader, ingen lesing.
- **Hemmelighetsskanner:** `scanStructuredForSecrets` kjøres over HVER rad før lagring (i skriveren FØR idempotenssjekken, så en forespørsel med et token aldri avslører om en nøkkel finnes, og igjen i SQL-laget som siste skanse) og over HVER eksporterte rad (i biter på 200); et funn AVVISER (`secret_detected`), aldri redigering.
- **Eksport:** `exportOutcomeLedger` gir eieren alle fire tabeller for ÉN tenant og ÉT rom (tak 20 000 rader per tabell, ellers `truncated: true`). PARTIAL: funksjon og kontrakt finnes, men ingen rute (§13). Skanningen dekker ALLE fire radtyper (hver for seg i tester, L4), og aktørens person og økt (som revisjonen lagrer ordrett) valideres (ID-format, høyst 128 tegn) og skannes FØR noe leses: ugyldig gir `invalid_input`, token-form gir `secret_detected`, og ingenting revideres. Eksporten har ingen egen autorisasjon (vilkår før kobling, §13).
- **Oppbevaring:** `runOutcomeRetention` kjøres av jobben (§7.3) per forretnings-tenant (standard 365 dager, `JARVIS_EV_OUTCOME_RETENTION_DAYS`, 30 til 3650). Et beslutningstre slettes når beslutningen og ALLE handlinger og observasjoner i treet er eldre enn grensen (den yngste raden avgjør); et eksperiment når det er eldre enn grensen og ingen beslutning peker på det.
  Biter på 200 beslutninger, hver i sin transaksjon, grensen regnes fra DB-klokka, og hver bit som slettet noe skriver revisjonsraden `outcome_ledger.retention_swept` (systemaktør, klasse A, kun tall). En bit som ikke slettet noe kan i dag også gi en rad (I1, `DEFERRED` til HYG1, §13).
  **Samtidig skriver (F-A9): en fersk rad slettes aldri.** Utvelgelsen av utløpte beslutninger og slettingen er egne setninger i samme transaksjon (READ COMMITTED), så en annen skriver kan committe en fersk observasjon eller handling på en utløpt beslutning imellom. Barne-DELETE har derfor SAMME aldersvilkår som utvelgelsen (`recorded_at` eldre enn grensen), ikke bare beslutnings-id. Den ferske raden blir stående, og beslutningens DELETE (eller en erstatningskjede, som en fersk observasjon som erstatter en gammel) feiler på FK-en (`23503`): HELE bitten for rommet (høyst 200 beslutninger, ingen revisjonsrad) rulles tilbake, jobben kaster `parent_not_found` etter at alle rom er forsøkt, og neste kjøring tar resten (beslutningen har nå en fersk rad og velges ikke lenger). Før F-A9 slettet barne-DELETE den ferske raden uten feil, og «den yngste raden avgjør» gjaldt bare på utvelgelsestidspunktet; testen er nå et innskutt skriveløp mot ekte Postgres.
  VALGT: «fersk rad vinner» fremfor å låse beslutningene (`FOR UPDATE`): en lås ville latt oppbevaringen vinne og avvist skriveren, og trenger en ny utvelgelse etter låsen (READ COMMITTED vurderer ikke `NOT EXISTS` på nytt). ÆRLIG GRENSE (`PARTIAL`): én fersk rad kan rulle tilbake en hel bit, med en forsinkelse til neste kjøring som pris (aldri tap), og feilen er signalet: en jobb som feiler gjentatte ganger uten at `more_pending` faller er en driftssak, ikke et bevis på at alt er slettet.
- **Erasure (Q-20):** memory_space-, tenant- og person-scope sletter alle fire tabeller INNENFOR rommets RLS-kontekst, barn før foreldre (observasjoner, handlinger, beslutninger, eksperimenter), og forhåndsvisningen er identisk med det som slettes (bevist med `expectedCounts`). SQL-en er avgrenset til rommet også uten RLS (testet med en superbruker-tilkobling). Person-scope sletter BESLUTNINGSTREET som en enhet: en beslutning er med når personen er aktør på selve beslutningen, på en handling eller observasjon i treet, eller på eksperimentet beslutningen hører til;
  andre aktørers rader i samme tre følger treet ut (FK-ene uten kaskade og erstatningskjedene tillater ikke en delvis sletting, og et tre uten beslutning eller eksperiment har ingen bevisverdi). Personens egne eksperimenter slettes sist. **conversation-scope røres bevisst IKKE:** `session_id` og `task_id` er korrelasjons-id-er uten innhold og uten fremmednøkkel.
  Sletter eieren et rom, slettes også vekstregisterets eksperimenttabeller i rommet (eksisterende erasure-vei), så neste kjøring av jobben ikke fører rommet inn igjen (bevist i flyttesten). Lageret står IKKE i `ERASURE_RETAINED`; denne pakken endret ikke `ERASURE_CATALOGUE_VERSION` (den er senere hevet til 5: først 3 da person-omfanget ble utvidet til hele minnekjeden og bekreftelseskortene kom med, deretter 4 med forpliktelsesmotorens tabeller og 5 da CRM-kjernen kom med i rom- og tenant-sletting), og det er ingen ny `BASELINE_REASON` i `d395-erasure-coverage.test.ts`.
  **Rom uten `memory_spaces`-rad (F-A10).** Lageret har ingen fremmednøkkel til `memory_spaces`, og skriveren sjekker bare at rommet er lærbart, så en rad kan ligge i et rom tenanten ikke har en `memory_spaces`-rad for. Slettingen dekker slike rom generelt, for alle romskopede tabeller i per-rom-planen (`docs/DATA_ERASURE.md` §3): tenant-scope går gjennom hvert rom, person-scope de kjente rommene og hvert rom uten rad, ett rom per RLS-kontekst. Forhåndsvisningen er fortsatt identisk med det som slettes. memory_space-scope tok alltid et rom som oppgis eksplisitt.

## 7. Koblingen i `apps/api`

### 7.1 Flagget og oppstartskontrollen

`JARVIS_EV_OUTCOME_LEDGER` leses ÉN gang per prosess (api), i `startOutcomeLedger`:

- usatt, tom streng eller `off`: AV. Ingenting skjer (et fryst no-op-runtime: `OUTCOME_LEDGER_OFF`).
- eksakt `on`: PÅ.
- alt annet (`On`, `true`, `1`, `yes`, en skrivefeil): api nekter å starte (kode 1). Loggen har `ev11_outcomes_config_invalid_refusing_to_start` med den lukkede koden `ev11_flag_invalid`, aldri verdien.
- med `on` må `JARVIS_EV_OUTCOME_RETENTION_DAYS` være usatt/tom (standard 365) eller et heltall 30 til 3650 (kun sifre: ingen fortegn, eksponent, heksadesimal eller mellomrom). Ellers nektes oppstart med koden `ev11_retention_days_invalid`. Variabelen kontrolleres KUN når flagget er PÅ.
- med `on` leser oppstarten lageret én gang (en tenant som ikke finnes gir 0 rader). Mangler tabellene (migrasjon 285 er ikke kjørt), nektes oppstart med `ev11_outcomes_startup_failed_refusing_to_start` og en fast kode (aldri en feiltekst), i stedet for en halv oppstart.
- med `on` og gyldig konfigurasjon logges `ev11_outcomes_enabled` (prosess og oppbevaringsdager).

Flagget står i `SERVICE_ENV.api` og i `migrate` (`infra/local/service-env.mjs`): utgivelses-CLI-en (`ops/nas/release.sh`, WP-EV8) leser det ved hver kjøring, KUN for å ta med lesingen av vellykkede utfall i SLO-rapporten når de utvidede tjenestemålene er på (ingen skriving, ingen jobb). Oppbevaringsdagene står kun i `api`, og workeren bruker ingen av dem. Compose er regenerert (`JARVIS_EV_OUTCOME_LEDGER` og `JARVIS_EV_OUTCOME_RETENTION_DAYS`, standard tom), og `.env.example` har en utkommentert blokk. Ingen hemmeligheter. Vakt: `apps/api/test/wpev11-env.test.ts`.

### 7.2 Rapportseksjonen EV-11

Seksjonen («Utfallslager», `mode: observe`) kommer fra `outcomeLedgerSection` og gis til Evolusjonsrapporten som `extraSections`. Den leser KUN tellinger: ett `counts()`-kall per lærbart rom (`personal`, `business`, `project`, `home`, `shared`), aldri summert eller sammenlignet på tvers av rom, aldri radinnhold, nøkler eller id-er.
Tallene gjelder rapportens egen tenant; første produsent fører under forretnings-tenanter, så en annen tenant står uten rader. Statusen er `OK`, eller `ATTENTION` når påstandstellingen er avkortet til de nyeste observasjonene i et rom.
Den gjengitte rapporten viser bare de første fire linjene per seksjon, så rekkefølgen er bevisst: rom med rader, påstandslinjene (høyst 24, resten i én sluttlinje), en linje om rommene uten rader (eller «Ingen rader ennå i noe lærbart rom (...)»), og deretter faste merknader (tenant-omfang, oppbevaring, kryss-rom nektet, «Læring er IKKE aktivert»).
Feiler lageret under lesingen, gjør rapporten seksjonen til UNKNOWN (`EV-extra-1`, «Ikke målt: målingen feilet») uten feilteksten: aldri en fabrikkert null. Med flagget AV finnes ingen seksjon og rapporten er uendret.

### 7.3 Jobben `evolution-outcome-ledger-sweep`

Registreres i `main.ts` KUN med flagget PÅ: `new DailyScheduler(pool, "evolution-outcome-ledger-sweep", 5)`, altså første tick etter kl. 05 Europe/Oslo, og ingen ny variabel for klokkeslettet. Planleggeren claimer dagen atomisk i `scheduler_state` (PRIMARY KEY (job_name, run_date)), gir høyst 4 forsøk per dag med backoff (1, 5 og 15 minutter) og tar over en hengt claim etter 15 minutter.
`failOnSweepFailures` gjør at ENHVER tenantfeil feiler kjøringen (planleggeren prøver igjen), mens hver tenant er isolert (en feil stopper aldri de andre og samles). Jobbnavnet er klassifisert i `MAINTENANCE_JOBS` (`packages/contracts/src/task-family.ts`).
Per forretnings-tenant (`listBusinessTenantIds`, høyst 200 per kjøring) kjøres to steg: (1) føring av avgjorte vekst-eksperimenter (§7.4), (2) oppbevaring (§6). Kjøringen er idempotent: en gjentakelse gir 0 nye rader.
Fra WP-MC9a går jobben gjennom MC9-planleggeren som et vanlig fan-out-sveip (`runOutcomeLedgerSweepForAllTenants`, sveipregisterets rad 24; se `docs/runbooks/WPMC9_ORG_RUNTIME.md` §4): uten en installert runtime er `sweepTargets` og `inOrgRuntime` rene gjennomløp, så listen, stegene, tellerne og logglinjene er uendret.
Loggen har kun tall og lukkede koder: `ev11_outcomes_sweep_completed` (tenanter, feilede tenanter, kandidater, førte, tak nådd, ikke-representerbare observasjoner, hoppede per lukket årsak, nye rader per slag, slettede rader, `retention_more_pending`), og ved feil `ev11_outcomes_projection_failed`/`ev11_outcomes_retention_failed` med en fast kode; fra WP-MC9a og kun med en MC9-runtime i `enforce` også `ev11_outcomes_org_runtime_failed` med den lukkede koden `org_facts_unavailable` (orgens fakta lot seg ikke lese, så kroppen kjørte ikke; telles i `failed_tenants`). En org som policyen ekskluderer er ikke en feil: føring og oppbevaring kjører ikke for den, og revisjonsraden `org_runtime.fanout_excluded` bærer fortellingen. Kjøringens `task_id` og `session_id` kommer fra planleggerens korrelasjon (`scheduledRunCorrelation`) og står på radene.

### 7.4 Første produsent: vekst-eksperimenter

`buildProjection` er ren (ingen modell, tilfeldighet eller klokke). `readGrowthSources` leser (kun SELECT, med tenant OG rommet `business` satt) siste utfall per eksperiment innenfor oppbevaringsgrensen, med plan, varianter og kildetypene til observasjonsradene; aldri hypotese, navn eller annen fritekst. Skriving går KUN via skriveporten; det skrives aldri tilbake til vekst-tabellene.

| Vekstregisteret | Lageret |
| --- | --- |
| Eksperiment med et utfall | ett lager-eksperiment (metode `ab_test`, domene `ads`, nøkkel `grw-exp:<id>`), ført som `running` og flyttet FREMOVER til `closed` (concluded) eller `aborted` (abandoned) |
| Hver behandlingsvariant | en beslutning (`ad_variant_test`, `strategy_key` = variantslag, subjekt = variant-id, risikoklasse `C` for budsjett- og bud-varianter, ellers `B`, `decided_at` = variantens opprettelse) og en observasjon med OPPSUMMERTE tall |
| Metrikk `ctr`/`cvr` | `proportion` (visninger og klikk, eller klikk og konverteringer, hentet fra utfallets egen lagrede evaluering, aldri regnet om fra levende data) |
| Metrikk `cpc`/`cpa`/`roas` | `ratio_of_sums`, som vakten ikke støtter: `insufficient_evidence` (`metric_unsupported`) |
| Kildetillit | `deterministic` KUN når regelen (ikke eieren) avgjorde OG alle observasjonsrader i vinduet er maskinkilder (`provider_sync`, `derived_from_campaign`); ellers `owner_confirmed` (påstanden blir da aldri mer enn `observed_after`) |
| Utfallstilstand | PER ARM (F-A2, §4): `SUCCESS` KUN for varianten utfallet pekte ut som vinner (`winner_variant_id`); `UNKNOWN` for alle andre armer, for alle armer ved `no_winner` og når utfallet ikke er avgjort; `ABORTED` (forlatt); aldri `FAILED` |
| Registreringstid | den SENESTE av planens `updated_at` og variantenes `created_at`, så en omskrevet plan aldri står som forhåndsregistrert |

Hoppe-årsaker er en lukket liste (`SKIP_REASONS`): `plan_missing`, `evidence_unreadable`, `evidence_mismatch`, `no_control`, `no_treatment`, `too_many_arms`, `variant_missing`, `id_unusable`, `min_sample_out_of_range` (planens krav til utvalg er under gulvet på 30 eller over taket: kravet heves aldri stille), `window_unusable` (det planlagte vinduet er uten bredde eller over 366 døgn, eller observasjonens vindu har ingen bredde etter at slutten er klippet til tidspunktet utfallet ble lagret; se under), `design_changed` (designet er endret etter at det ble ført: ingenting føres på nytt), `status_conflict`; lagerets egne avslag telles som `rejected_<grunn>`.
Produsenten oppgir aldri kausal tillit og kan ikke heve en påstand; tall den ikke kan representere (klikk over visninger) føres ikke. Høyst 200 eksperimenter per tenant per kjøring (de nyeste først; taket er synlig i oppsummeringen, aldri stille). Ingen handlingsrader føres. `control_share_bp` er nominell (`floor(10000 / (behandlinger + 1))`, vakten bruker den ikke).

## 8. Aktivering (kontrollert, ingenting gjøres av seg selv)

Migrasjon 285 er kjørt av `migrate`-tjenesten ved første utrulling av denne versjonen (tabellene finnes og er tomme også med flagget AV). Slik slås lageret på:

1. Kontroller at tabellene finnes (`outcome_ledger_experiments`, `outcome_ledger_decisions`, `outcome_ledger_actions`, `outcome_ledger_observations`) og at `jarvis_app` har SELECT/INSERT/DELETE (eksperimenter i tillegg UPDATE på kolonnene `status` og `status_changed_at`).
2. Beslutt oppbevaringen (standard 365 dager) og sett eventuelt `JARVIS_EV_OUTCOME_RETENTION_DAYS` (30 til 3650).
3. Sett `JARVIS_EV_OUTCOME_LEDGER=on` i api-miljøet og start KUN api på nytt (workeren røres ikke).
4. Kontroller loggen: `ev11_outcomes_enabled` med `process: "api"` og riktig oppbevaring; ingen `ev11_outcomes_config_invalid_refusing_to_start` eller `ev11_outcomes_startup_failed_refusing_to_start`.
5. Første jobb kommer neste dag etter kl. 05 (Europe/Oslo). Kontroller `scheduler_state` for `evolution-outcome-ledger-sweep` (fullført, `attempts` 1) og loggen `ev11_outcomes_sweep_completed` (`failed_tenants: 0`).
6. Kontroller seksjonen EV-11 i Evolusjonsrapporten: tellinger per rom og «Læring er IKKE aktivert».
7. Brukes en test-tenant først: ingen produksjonsdata trengs for å se at jobben, seksjonen og slettingen virker.

Ingenting av dette er gjort på NAS eller live (§14).

## 9. Tilbakerulling

Sett `JARVIS_EV_OUTCOME_LEDGER=off` (eller fjern den) og start api på nytt: ingen seksjon, ingen jobb, ingen lesing og ingen logglinje; prosessen er identisk med før. Radene som er skrevet står som inerte, uforanderlige bevis og påvirker ingenting; de kan slettes via erasure (rom, tenant, person) eller oppbevaringen (hvis flagget slås på igjen).
Migrasjon 285 er forward-only (tabellene kan stå tomme eller fulle). En feil under oppstart med flagget PÅ stopper api i stedet for å starte halvt: sett flagget AV for å komme opp igjen.

## 10. Risikoklasse per handling (til senere produsenter)

A-D styrer HVORDAN en handling utføres, aldri OM eieren har kapabiliteten (D-41). Registrering av et eksperiment, en beslutning, en handling eller en observasjon: klasse A, intern, idempotent og bare i modulens egne tabeller. Eksport: lesing for eier (ingen sideeffekt). Oppbevaring: klasse A, en systemoppgave med revisjonsrad, eierens egen konfigurerte grense.
Sletting: den eksisterende erasure-veien (klasse D, uendret). En ny produsent MÅ selv vurdere risikoklassen til handlingen den beskriver (`risk_class` på beslutningen); lageret gir aldri en tillatelse.

## 11. Idempotens, samtidighet og klokker

Samtidige skrivere med samme nøkkel gir én rad og én gjentakelse: UNIQUE-begrensningen er det siste forsvaret, og taperen av kappløpet (SQLSTATE `23505`) slår opp raden på nytt ÉN gang og får da en gjentakelse (samme innhold) eller `idempotency_conflict` (annet innhold); begge utfall er festet deterministisk i `wpev11-recorder-db.test.ts` (mot en ikke-committet like rad).
`recorded_at` er DB-tid ved innsetting, ikke commit-rekkefølge; en forbruker av `listByCursor` må være idempotent og kan lese på nytt fra en sikkerhetsmargin.
Kursoren er `(recorded_at, id)`: hver tabell leses i SQL (databasens kollasjon for id), og sammenslåingen av de fire tabellene bruker JavaScripts strengrekkefølge for id. Id-ene har distinkte prefikser per tabell (`oex_`, `odc_`, `oac_`, `oob_`) og lik `recorded_at` på mikrosekund er sjelden, så forskjellen gir i praksis ingen omordning; den er en dokumentasjonsnote (INFO), ikke en kjent feil, og ingen forbruker er koblet.
`registered_at` kan KUN oppgis av skriveren bundet til kilden `growth_experiment_projector` (en deterministisk produsent som gjengir kildens eget registreringstidspunkt, aldri senere enn `recorded_at` og aldri mer enn 4016 døgn før); alle andre får DB-klokka (stempelet overstyrer en oppgitt verdi, F-A5).
Å stole på en kildes klokke er en egen åpen risiko (§14). En avbrutt jobb fortsetter uten duplikater (festet ved hvert skrivepunkt i `wpev11-projector-db.test.ts`).

## 12. Sikkerhetsflater endret (til reviewer)

- **Enkelt-eier (`config/continuity/single-owner.json`):** ny funksjon `outcome_evidence` med eier `ev.outcome-ledger`; `jx.impact-ledger` har `ev.outcome-ledger` som grunnlag. Pinnene (`modules/core/test/fixtures/wpjx0-owner-lib.ts`, `wpjx0-single-owner.test.ts`) er oppdatert bevisst: 13 til 14 funksjoner i filen, og 12 til 13 av dem med eier (`goal_hierarchy` er et dokumentert gap uten eier).
- **Manifest-regel (`config/program/manifest.json`):** `single-outcome-ledger` (navnemønsteret for utfallstabeller har kun `ev.outcome-ledger` som eier); `ci_outcome_evidence` er fjernet fra `ci.experience-ledger` (leser via leseporten), og gulvet for planlagte `ci_`-tabeller i `packages/contracts/test/wpci0-ownership-guards.test.ts` er senket bevisst fra 14 til 13 (med `not.toContain("ci_outcome_evidence")`).
- **Programindeksen:** `ev.outcome-ledger` står som `dormant` med to filer i `apps/api/src` som `code_paths`, avhengigheter `core.memory` og `ua.growth`; `core.api` har avhengigheten `ev.outcome-ledger`; fingeravtrykkene er skrevet med `--write` (aldri `--bump`), også for `ci.contracts` fordi `packages/contracts/src/task-family.ts` er en av dens kontraktfiler.
- **Hemmelighets-sink-baseline (`modules/core/test/fixtures/secret-sink-baseline.json`):** fire verifiserte rader (`store.ts`; eksperimenter har to skrivinger: INSERT og UPDATE av status).
- **Behandlingsoversikt (`docs/security/PROCESSING_INVENTORY.md`):** ny seksjon (d420-vakten).
- **Erasure-planen (`modules/erasure/src/plan.ts`):** fire tabeller i rom-/tenant-scope og i person-scope (beslutningstreet som enhet). d395 og H3-vaktene er grønne UTEN endring.
- **Importgraf-vakten (`wpev11-importgraph.test.ts`):** lese- og skrive-flaten importeres av NØYAKTIG `apps/api/src/outcome-ledger-wiring.ts` (likhet, ikke delmengde), og koblingen er den eneste produksjonskonstruksjonen av skriveren, bundet til projektorens kilde (F-A5); projektoren importerer ikke pakken; `modules/{policy,tool-gateway,core,erasure,growth,model-gateway}` og `packages/contracts` importerer aldri pakken; `main.ts` og `server.ts` importerer den ikke;
  SQL-stier (INSERT/UPDATE kun i `store.ts`, DELETE kun i `retention.ts` og `plan.ts`, TRUNCATE ingen steder); tabellnavn som strengliteral bare i listede filer.
- **Miljø og compose:** to nye variabler i `SERVICE_ENV.api` (ingen hemmeligheter, ikke i workeren), compose regenerert, `.env.example` (§7.1).
- **Jobbklassifisering:** `evolution-outcome-ledger-sweep` i `MAINTENANCE_JOBS` (`packages/contracts/src/task-family.ts`), pinnene 28 til 29 i `modules/core/test/wpci0-source-map.test.ts` og `packages/contracts/test/wpci0-task-family.test.ts`.
- **Avhengighet:** `@jarvis/outcome-ledger` (workspace) i `apps/api/package.json` og `pnpm-lock.yaml`.
- **Ikke endret:** Policy Gateway, verktøy-gatewayen, `readiness.ts`, `JARVIS_EV_VERIFIED_GATES`, `learning-phases.ts`, `MANIFEST_MINIMUMS`, den frosne gulvregelen, `apps/api/src/evolution-source.ts`, kontrollsenterets `PORTS`, `apps/api/src/worker-main.ts`. Ingen ny rute, ingen modellverktøy, ingen ny hendelsestype.

## 13. Hva er DEFERRED eller PARTIAL (aldri stille utelatt)

- **DEFERRED:** produsenter for salg, koding, modeller, stemme og personlige rom (venter på UA-3/4/7 og EV12/EV13); historikk som input til leseporten (EV2/EV15); effektvisning for JX6b; EX8; projeksjoner for CI1b/CI4 og endring av `learning-phases.ts`; tillatende tverr-rom-policy (deny-all til eieren har besluttet noe annet);
  oppføring av jobben i personvernsenterets `RETENTION_JOBS` og av EV-11 i kontrollsenterets `PORTS`; utsending av hendelser (ingen ny hendelsestype); holdout-SET i `ev.eval-lab`; regel i den frosne gulvregelen; aktivering på NAS.
- **PARTIAL:** HTTP-rute og eier-eksport via grensesnitt (funksjonen og kontrakten finnes); oppbevaringen dekker kun forretnings-tenanter (`listBusinessTenantIds`, høyst 200 per kjøring); samtidighetskanten i §6 er akseptert, ikke fjernet.
- **BUILT_UNWIRED (F-A5):** eierens skriver (kilden `owner_confirmed_entry`: bygd og testet, men ingen produksjonskode konstruerer den; koblingen bygger bare projektorens) og `assignArm` (tildeling av enheter til armer). Kildebindingen er en prosessintern tillitsgrense, ikke en autentisering (§3), og tidsgulvet på 4016 døgn stopper ikke bakdatering innenfor gulvet: det gjør bare at kun projektorens skriver kan oppgi `registered_at`.
- **BUILT_UNWIRED, vilkår FØR noe kobles (L3):** (a) `exportOutcomeLedger` har ingen EGEN autorisasjon: den tar tenant og rom fra kalleren og lar RLS følge dem, så den som kobler den til en rute MÅ først autorisere eieren for NØYAKTIG den tenanten og det rommet og hente aktøren fra den autentiserte økten (aktørens person og økt valideres og skannes nå i eksporten, men det er ikke en autorisasjon). (b) `PgOutcomeLedgerReader.listByCursor` gir radene uten hemmelighetsskann (skanningen skjer ved skriving og i eksporten); en forbruker må ikke videresende dem uskannet. (c) `CrossSpaceGuard` har ingen produksjonsbruker og avslår alltid. Rettet nå fordi det var billig og farlig: en policy som svarer med et avvist løfte felte prosessen (ubehandlet avvik), formålet ble lagret ordrett i revisjonen (nå en lukket verdi), og aktørens ID i eksportrevisjonen ble lagret uskannet. (d) **G1 og G2 (raden under) SKAL være rettet FØR noen kaller `CrossSpaceGuard` eller `exportOutcomeLedger` fra produksjonskode.** Vilkåret gjelder selve kallet, ikke flagget: begge er `BUILT_UNWIRED` og har ingen produksjonsbruker i dag.
- **DEFERRED (HYG1, fra delta-review 1; tre produksjonspunkter, ingen er stille):** hver rettelse endrer produksjonskode og krever derfor en ny uavhengig delta-review (D-529 (c)); de er ført til hygienepakken (HYG1) og er IKKE gjort ennå.
  (G1, LOW) `privacy.ts` (`CrossSpaceGuard`, `BUILT_UNWIRED`): felt leses én gang etter validering og kopieres, og avslagsrevisjonen bruker kopien. Skal være gjort før vakten kalles fra produksjonskode (vilkår (d) over).
  (G2, LOW) `export.ts` (`exportOutcomeLedger`, `BUILT_UNWIRED`): aktørens felt leses én gang etter validering og kopieres, og revisjonen bruker kopien. Skal være gjort før eksporten kalles fra produksjonskode (vilkår (d) over).
  (I1, INFO) `retention.ts` (oppbevaringsjobben: kjører bare med flagget PÅ, `DORMANT` som standard): revisjonsrad bare ved faktisk sletting. I dag kan en bit uten sletting også gi en revisjonsrad; slettingen og tellingene er riktige, så det er støy i revisjonen, ikke tap av data.
- **DEFERRED (L5, opake ID-felt):** `subject_id`, `verifier_ref`, `measurement_source_id` og `action_ref.id` er opake ID-er (tegnene `A-Za-z0-9._:-`, høyst 128 tegn, hemmelighetsskann ved skriving), ikke fritekst, og den eneste produsenten (vekstregisteret) gir slugs og ID-er. Skanneren fanger kjente mønstre, ikke vilkårlige opake strenger. Personsletting matcher KUN `actor_person_id` (og eksperimentets aktør): en person som bare nevnes i et opakt ID-felt blir ikke funnet. Tilstanden er DORMANT (ingen ekstern produsent); en ekstern produsent krever en eierbeslutning og en DPIA-vurdering (eierpunkt E4) FØR den kobles. Eier: «eier».
- **DEFERRED (L6, projektorens fakta):** `control_share_bp` er den nominelle `floor(10000 / (behandlinger + 1))`, ikke den realiserte andelen (vakten bruker den ikke), og `confounders` er alltid `[]` (kildens egne konfundere leses ikke). En deterministisk, forhåndsregistrert og lukket vekst-observasjon kan derfor nå `causal_confidence: high`; det betyr her «ingen konfundere REGISTRERT», ikke «ingen finnes». Å lese konfundere og realisert andel fra kilden er `DEFERRED` (eier «EV11-oppfølger»). Å kappe tilliten ved `high` er bevisst IKKE gjort: det ville fjernet `improved`-stien, og D-41 sier at en rettelse aldri fjerner en kapabilitet for å få grønt.
- **DEFERRED (I7, kapasitet):** ingen radkvote per tenant eller rom. En reviewer målte `counts()` til 565 ms ved 5 100 observasjoner (påstandstellingen er da avkortet, `truncated`); sveipet har tak på 200 tenanter og 200 eksperimenter per tenant per kjøring uten vannmerke; `statement_timeout` og låsoppførsel under oppbevaring er ikke målt. Mål: radkvote og indeksgjennomgang før en produsent med volum kobles (eier «HYG1»).
- **DEFERRED (kjente grenser etter fix-runde 1; ingen er stille):**
  (1) Projektoren har ingen vannmerke: den leser høyst 200 eksperimenter per tenant per kjøring, de nyeste først, så et eldre eksperiment føres ikke så lenge det finnes 200 nyere innenfor oppbevaringsgrensen (det føres først når de nyere eldes ut); taket vises i oppsummeringen. Vannmerke eller sidevis lesing er `DEFERRED` til en produsent med volum kobles.
  (2) Oppbevaringen ser ikke på eksperimentets status: et gammelt eksperiment uten beslutninger slettes også når det står som `running`.
  (3) Ingen SRM-kontroll (skjev fordeling mellom armene): vakten krever utvalgsgulvet i begge armer, men sammenligner ikke størrelsene (100 000 mot 100 godtas), og `control_share_bp` brukes ikke. `DEFERRED` sammen med estimatorvalget (eierpunkt E7).
  (4) `registered_at` og `decided_at` er kildens egen påstand innenfor gulvet på 4016 døgn, og `decided_at` kan ligge opptil 5 minutter etter lagringstidspunktet (CHECK `decided_ck`). Det er kildebindingen i §3, ikke tidsstemplene, som beskytter mot bakdatering.
  (5) Den lagrede `causal_confidence` er et skrivetids-øyeblikksbilde og kan stå som `medium` eller `high` ved siden av en påstand som er `insufficient_evidence` (for eksempel `estimators_disagree`, eller `superseded` når raden senere er erstattet). Lesingen utleder påstand og tillit på nytt; eksporten gir det lagrede øyeblikksbildet. En forbruker bruker den utledede påstanden, aldri den lagrede tilliten alene.
  (6) Et eksperiment hvis registreringstid ligger mer enn 4016 døgn tilbake avvises av tidsgulvet (§3) og telles som `rejected_<grunn>` i oppsummeringen (en kantsak: det føres ikke, og det feiler ikke jobben).
- **Projektoren:** ingen handlingsrader føres; `control_share_bp` er nominell; `min_sample_per_arm` er planens `min_impressions_per_variant` brukt på metrikkens nevner (`min_conversions_per_variant` kontrolleres ikke på nytt), og ført UENDRET: et krav under gulvet (30) eller over taket (1 000 000 000) gir `min_sample_out_of_range`, aldri en stille heving; `cpc`/`cpa`/`roas` gir `insufficient_evidence`; `derived_from_campaign` arver tilliten til Jarvis' egne rader;
  annonsenivå-synkroniseringen er DEFERRED i vekstmodulen, så en påstand over `observed_after` krever i praksis `derived_from_campaign` eller `provider_sync` og et regelavgjort utfall; høyst 200 eksperimenter per tenant per kjøring uten vannmerke; eksperimenter med `design_changed` hoppes over.
  Målevinduet (F-A4): eksperimentets designvindu er planens vindu uendret (høyst 366 døgn, ellers `window_unusable`), men observasjonens vindu klippes til tidspunktet utfallet ble lagret i vekstregisteret når det er før planlagt slutt, så en observasjon aldri beskriver tid som ikke var målt; har det klippede vinduet ingen bredde hoppes eksperimentet over (`window_unusable`).
  Databaseregelen «lukket først etter planlagt `window_end`» (en OL002-utvidelse) er `DEFERRED`: vekstmodulen lukker eksperimenter før planlagt slutt og appen kan ikke endre et eksperiments vindu etterpå, så regelen ville avvise riktige data. Heller ikke kontrollen «observasjonens vindu ligger innenfor eksperimentets vindu» er bygd (`DEFERRED`); inntil videre gjelder bare regelen om at et vindu ikke kan ende etter lagringstidspunktet.
- **Statistikk (§4):** ingen korreksjon for flere sammenligninger; plan-nivået `confidence_level` følger ikke med (alltid 95 %); selv med gulv 30, 5 treff og 5 bom og enige estimatorer kan en påstand ved små utvalg stå der Fishers eksakte test ikke ville gitt den (målt omfang i §4, `NOT VERIFIED`); høyere gulv og eksakt estimator for små utvalg er `DEFERRED` (eierpunkt E7);
  vakten er aldri mildere enn vekstens samlet-varians-test ved p 0,05 (festet i en krysstest), men vekstens egen avgjørelse er strengere (justert nivå, praktisk terskel og plannivå): derfor er vekstens dom en ØVRE GRENSE for armer fra vekst-produsenten (F-A2, §4). Bare vinnerarmen er målt; `no_detectable_change`, `worsened` og `improved` for en toer finnes ikke fra denne produsenten (`PARTIAL`, avledning per arm fra vekstens `vs_control` er `DEFERRED`, eierpunkt E7).

## 14. Tester og NOT VERIFIED

Kommandoer (DB-tester kjøres som en vanlig bruker, ikke root; maks to arbeidere; ingen hele-suite): `npx vitest run modules/outcome-ledger packages/contracts/test/outcome-ledger.test.ts modules/erasure/test/wpev11-outcome-ledger-erasure-db.test.ts apps/api/test/wpev11-boot.test.ts apps/api/test/wpev11-env.test.ts apps/api/test/wpev11-flow-db.test.ts apps/api/test/wpev11-growth-crosscheck.test.ts apps/api/test/wpev11-projector-db.test.ts apps/api/test/wpev11-projector.test.ts apps/api/test/wpev11-sweep.test.ts apps/api/test/wpev11-wiring.test.ts apps/api/test/wpev11-runbook.test.ts`.

Antall tester per fil etter fix-runde 2 (et øyeblikksbilde, ikke en vakt; summen 607 i 21 filer ble kjørt grønn som vanlig bruker):

| Fil | Tester | Slag |
| --- | --- | --- |
| `modules/outcome-ledger/test/wpev11-db-schema.test.ts` | 32 | DB, negative: RLS A/B, rom, CHECK, FK, triggere, rettigheter |
| `modules/outcome-ledger/test/wpev11-recorder-db.test.ts` | 45 | DB: idempotens, løp, hemmeligheter, kilder |
| `modules/outcome-ledger/test/wpev11-reader-db.test.ts` | 20 | DB |
| `modules/outcome-ledger/test/wpev11-retention-db.test.ts` | 35 | DB |
| `modules/outcome-ledger/test/wpev11-export-db.test.ts` | 11 | DB |
| `modules/outcome-ledger/test/wpev11-privacy-db.test.ts` | 14 | DB, negative: tverr-rom og ikke-lærbare rom |
| `modules/outcome-ledger/test/wpev11-causality.test.ts` | 55 | enhet |
| `modules/outcome-ledger/test/wpev11-experience.test.ts` | 42 | enhet |
| `modules/outcome-ledger/test/wpev11-vocabulary-parity.test.ts` | 47 | enhet |
| `modules/outcome-ledger/test/wpev11-importgraph.test.ts` | 52 | statiske vakter (negative) |
| `packages/contracts/test/outcome-ledger.test.ts` | 44 | enhet |
| `modules/erasure/test/wpev11-outcome-ledger-erasure-db.test.ts` | 17 | DB |
| `apps/api/test/wpev11-projector.test.ts` | 46 | enhet |
| `apps/api/test/wpev11-projector-db.test.ts` | 49 | DB, inkl. avbrudd ved hvert skrivepunkt |
| `apps/api/test/wpev11-wiring.test.ts` | 24 | enhet |
| `apps/api/test/wpev11-sweep.test.ts` | 8 | enhet |
| `apps/api/test/wpev11-env.test.ts` | 13 | enhet (miljø og compose) |
| `apps/api/test/wpev11-growth-crosscheck.test.ts` | 18 | enhet (krysstest mot vekstmodulen) |
| `apps/api/test/wpev11-flow-db.test.ts` | 16 | DB, flyttest av den ekte sammensetningen |
| `apps/api/test/wpev11-runbook.test.ts` | 13 | enhet (dokumentvakt for denne runbooken) |
| `apps/api/test/wpev11-boot.test.ts` | 6 | ekte prosess mot embedded Postgres (ca. 160 s), se under |

Ekte oppstart (F-A11): `apps/api/test/wpev11-boot.test.ts` starter den ekte `main.ts` som egen prosess mot embedded Postgres (runtime-rollen er NOSUPERUSER/NOBYPASSRLS, ett regelavgjort vekst-eksperiment). Et lite `Date`-skall lastet med `--import` setter klokken KUN i barneprosessen, slik at «etter kl. 05 Europe/Oslo» kan prøves uten å vente (DB-klokka og testprosessen er urørt).
K1: flagget AV gir ingen `ev11_`-linje, ingen jobbrad og ingen rader i lageret, selv om jobben ville vært forfalt, og spørsmålet «hvordan utvikler du deg» gir ingen «Utfallslager»-seksjon. K2b: flagget PÅ med klokka før kl. 05 logger beredskapslinjen, men jobben kjører ikke. K2: flagget PÅ etter kl. 05 gir `ev11_outcomes_enabled`, nøyaktig én `ev11_outcomes_sweep_completed`, én fullført jobbrad og lagerrader 1/1/0/1 (eksperimenter, beslutninger, handlinger, observasjoner; ingen handlingsrad føres).
K3: flagget PÅ (ekte klokke) gir seksjonen «Utfallslager» fra den ekte inngangen (`/chat`). K4: `On` og `on ` (med mellomrom) gir kode 1 og `ev11_flag_invalid`, aldri «listening». Kildetekst-skanningene i de andre filene er beholdt som tilleggsvakt. Testen tar ca. 160 s.
`PARTIAL`: flagget PÅ uten migrasjon 285 er dekket på enhetsnivå (`wpev11-wiring.test.ts`), ikke i en ekte prosess.

Mutasjonstesting: de første 77 egne mutantene (RLS og rom-policy, CHECK-ene, påstandsvakten, tverr-rom-nekt, idempotens, hemmelighetsskann, flagg-tolkning, oppbevaring, sletting, projektorens idempotens og koblingen) og over 160 til i fix-runde 1 (gulv, vekstens dom per arm, metrikkbinding, vinduskrav, kildebinding, erstatning, oppbevaring, sletting, boot-koblingen, avkorting, tverr-rom-vakten og eksporten) ble kjørt hver for seg mot testene (aldri sammen med en commit); de som overlevde første kjøring ble drept med nye tester eller var ekvivalente (koden ble da forenklet eller det ble dokumentert), og resultatene står i leveringsrapportene, ikke i repoet.
Fix-runde 2 (kun tester og dokumentasjon, ingen produksjonskode): tre mutanter som overlevde delta-reviewen (taket på observasjoner i leseren, avvik i bare ett av eksperiment og arm i skriveren, og verdi utenfor 0 til n i andelsestimatoren) er drept med nye tester.

`NOT VERIFIED` (ingenting er kjørt mot NAS eller virkelige utfall): ytelse og volum; at estimatoren er den eieren vil ha (Wald, ikke t-test; ingen korreksjon for sekvensiell testing eller flere sammenligninger); type-I-raten ved avhengige data, titting og SRM (ikke simulert, §4); at en kildes `registered_at` er til å stole på; at `recorded_at` (DB-tid ved innsetting) holder som markør uten commit-rekkefølge;
at jobben kl. 05 passer lasten på NAS; at vekstregisteret i drift har avgjorte utfall med nok maskinkilder til at en påstand blir mer enn `observed_after`; at retensjonens samtidighetskant (§6) er akseptabel i drift; ekte utfall fra UA-3/4/7; og DPIA-vurdering av utfallsdata.

## 15. Eierhandlinger (ikke besluttet)

Eier bestemmer: oppbevaringstid (standard 365 dager), om tverr-rom-læring skal være tillatt (nå deny-all), om utfallsdata trenger egen DPIA-linje, om statistikkmetoden (Wald, 95 %, ingen flerhetskorreksjon) er den eieren vil ha, og når (og om) lageret aktiveres.
