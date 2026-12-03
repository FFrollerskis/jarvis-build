# WP-CI0: grensesnittrevisjon for læringslaget (HF6 CI-0)

> **Status: bygd og testet, DORMANT, ikke koblet, NOT VERIFIED mot noen kjøretid.** Pakken er rene kontrakter, rene funksjoner, data og vakter. Ingen migrasjon, ingen DB, ingen flagg, ingen importør i `apps/*`, ingen hendelser sendes eller leses av kjørende kode. Alle 22 DoD-rader og alle 15 App C-rader står OPEN (se «Akseptansekart»): en vakt som finnes, beviser ennå ingen atferd.

CI-0 er revisjonen av grensesnittene FØR noe `ci_*`-skjema bygges. Programindeksen (WP-PGA) har eierskapskartet; denne pakken legger til det som manglet for at CI1a/CI1b ikke skal gjette: typede konsument-minimum-kontrakter for hendelsene læringslaget leser, en lukket oppgavefamilie-baseline med et kilde- og oppbevaringskart, en fase- og portvakt som holder læringsatferd AV, negative eierskapsvakter og et akseptansekart.

## 1. Hva som ligger i pakken

| Del | Fil | Rolle |
|---|---|---|
| Hendelseskatalog og byggeklosser | `packages/contracts/src/learning-events.ts` | `CI_EVENT_CATALOG` (20 App B-navn), konsument-minimum-skjemaer, `RefSchema`, `ScopeRefSchema`, `OutcomeStateSchema`, `RiskClassSchema`, `parseCiEvent`, `parseCiEventFromEnvelope` |
| Oppgavefamilier og kilder | `packages/contracts/src/task-family.ts` | `TASK_FAMILIES`, `classifyTaskFamily`, `CI_SOURCE_MAP`, `mayReadColumn` |
| Fase- og portvakt | `packages/contracts/src/learning-phases.ts` | `CI_PHASES` (CI-0..CI-11), `ciPhaseReadiness` (alltid `activation_decision: false`) |
| Akseptansekart | `config/learning/acceptance-map.json` | 22 DoD-rader og 15 App C-rader, alle OPEN |
| Programindeks | `config/program/components/ci.contracts.json` | skjerven som eier de tre kontraktfilene (built_unwired) |
| Rene tester | `packages/contracts/test/wpci0-*.test.ts` | byggeklosser, hendelser, konformitet mot DX1, oppgavefamilier, fasevakt, eierskapsvakter, akseptansekart |
| Repo-vakter | `modules/core/test/wpci0-*.test.ts` | kildekart mot migrasjoner/sletteplan, fasetabell mot indeks og flagg, katalogparitet, konformitet mot EX sitt ordforråd, SEC2-paritet, denne runbooken |

Eierskap og avgrensning (D-64-porten, kjørt): læringslagets `ci_*`-projeksjon er `JARVIS_CANONICAL` med refs til de autoritative kildene; ingen ekstern leverandør, ingen tredjepartsavhengighet, `CORE_DEPENDENCY_DECISION_REQUIRED=false`. Duplikatkontrollen mot evneregisteret (EV-18), JX, EX, MC og utfallsregisteret (EV-11) er de negative vaktene under.

## 2. Eierskapskart for hendelsene

Tabellen er generert fra katalogen og programindeksen og leses av `modules/core/test/wpci0-runbook.test.ts`: en rad som ikke stemmer med katalogen eller skjervene feller testen. «Status» er hendelsens status hos eieren i `events_out` (`planned` = ingen kontrakt i kode ennå; `contract_only` = typet kontrakt finnes, aldri sendt).

| Hendelse | Eier (komponent) | Konsumenter | Rolle | Status |
|---|---|---|---|---|
| `TaskCompleted` | `core.event-transport` | `ci.experience-ledger` | konsument-minimum | contract_only |
| `CommitmentClosed` | `jx.commitments` | `ci.experience-ledger` | konsument-minimum | planned |
| `ReminderMissed` | `jx.commitments` | `ci.experience-ledger` | konsument-minimum | planned |
| `CallCompleted` | `jx.crm-calls` | `ci.experience-ledger` | konsument-minimum | planned |
| `CRMOutcome` | `jx.crm-calls` | `ci.experience-ledger` | konsument-minimum | planned |
| `CorrectionReceived` | `core.event-transport` | `ci.experience-ledger` | konsument-minimum | contract_only |
| `ObservationDeferred` | `ua.situations` | `ci.experience-ledger` | konsument-minimum | planned |
| `KnowledgeNeeded` | `ci.human-knowledge` | `jx.knowledge-gap-workspace` | produsert (HF6) | planned |
| `EvalRequested` | `ci.skill-learning` | `ev.eval-lab` | produsert (HF6) | planned |
| `EvaluationCompleted` | `ev.eval-lab` | `ci.skill-learning` | konsument-minimum | planned |
| `CapabilityStateChanged` | `ev.capability-registry` | `ci.skill-learning` | konsument-minimum | planned |
| `PersonalityProposalDisposition` | `ev.evolution-gates` | `ci.relational-learning` | konsument-minimum | planned |
| `ExpertVersionRecalled` | `ex.expert-registry` | `ci.recall-unlearning` | konsument-minimum | planned |
| `DataDeletionRequired` | `mc.privacy-erasure` | `ci.recall-unlearning` | konsument-minimum | planned |
| `ProgramContractMismatch` | `program.contract-compat` | `ci.experience-ledger`, `ev.evolution-gates` | konsument-minimum | planned |
| `IncidentOpened` | `ua.incidents` | `dx.diagnostic-index` | konsument-minimum | planned |
| `DiagnosticBundleReady` | `dx.diagnostic-index` | `ci.consolidation`, `ev.evolution-gates` | konsument-minimum | planned |
| `FaultFingerprintMatched` | `dx.diagnostic-index` | `ci.consolidation`, `ev.evolution-gates` | konsument-minimum | planned |
| `RuntimeBaselineChanged` | `ev.evolution-gates` | `dx.diagnostic-index` | konsument-minimum | planned |
| `OperationalGateChanged` | `program.operational-gates` | ingen | referanse | contract_only |

Læringslaget produserer nøyaktig to hendelser (`KnowledgeNeeded`, `EvalRequested`; strenge skjemaer). Hendelsene som eies av andre planer (17 av dem) har et konsument-minimum (`.passthrough()`); `OperationalGateChanged` har bare en oppføring som peker på `packages/contracts/src/program/gate-events.ts` (ingen import, ingen kopi).

**Avvik og hull (rapportert, ikke rettet i andre planers filer):**

1. `ObservationDeferred` (eier `ua.situations`) og `IncidentOpened` (eier `ua.incidents`) har ingen planlagt produsentpakke i noen plan: skjervene finnes, men ingen arbeidspakke eier hendelsen.
2. `OperationalGateChanged` har ingen konsument i indeksen (ingen skjerv har den i `events_in`).
3. Strømlisten i planen nevner en hendelse `ScopeChanged` (MC til læringslaget) og et relasjonsforslag fra læringslaget til EV-13/14; ingen av dem står i hendelseskatalogen (App B), så ingen kontrakt er bygget for dem.
4. DX1-grenser (kjente, dokumentert som egne tester i `wpci0-conformance.test.ts`): en `kind:id`-ref over 120 tegn og en rent numerisk `dedupe_key` kan produsenten sende, men konsumentvisningen avviser dem (lukket feil, aldri avkorting). `trust_level` ligger i konvolutten og er ikke del av konsumentvisningen.
5. `ci.contracts` er ikke bundet til porten G09 (eierens port for læringslaget); det er et forslag, ikke gjort her.
6. CI-7 og CI-11 har ingen `ci.*`-skjerv ennå (se fasetabellen); forslag: en skjerv per fase når de får kode.

## 3. Konsument-/produsentregelen

CI0 skriver KONSUMENT-MINIMUM: det læringslaget må kunne lese. Produsenten (planen som eier hendelsen) skriver produsentkontrakten og en konformitetstest mot minimumet, og den av de to pakkene som flettes SIST legger testen. DX1 var allerede flettet da CI0 ble bygd, så `packages/contracts/test/wpci0-conformance.test.ts` er konformitetstesten for `TaskCompleted` og `CorrectionReceived` (alt en DX1-produsent kan sende gyldig, kan læringslaget lese).

Der en produsent allerede har kode, men ennå ikke en hendelseskontrakt, leses ordforrådet fra koden: EX0ac har tilbakekallsårsakene i `modules/expertise/src/recall.ts`. Et tilbakekall er et sikkerhetssignal og avvises aldri fordi årsaken er ny, så `recall_reason` er en åpen, form-låst kode i konsument-minimumet (en lukket liste utledet fra planen ville avvist fire av EXs seks årsaker), og `modules/core/test/wpci0-ex-conformance.test.ts` leser EXs liste direkte.

`modules/core/test/wpci0-catalog-parity.test.ts` holder regelen ved lag: når en annen plan registrerer en ny typed hendelsestype i DX1-registeret (eller flytter eier-skjerven forbi `planned`), feller testen til CI0 har en konformitetstest for typen og dekningslisten er endret bevisst.

Konsumentvisningen leverer bare minimumsfeltene videre (ekstra felt rapporteres kun med navn), og scope, aktør og sporing hentes alltid fra konvolutten, aldri fra nyttelasten. Ingen felt kan bære rått innhold: kun refs, koder, enum, begrensede tall, ISO-tid, semver og korte etiketter (`wpci0-events.test.ts` går strukturelt gjennom hvert skjema). Kontraktene begrenser FORM, ikke innhold: en hemmelighetsformet streng i ID-alfabetet består formkravet, og skrivestiens SEC2-skanner (`scanStructuredForSecrets`) er den ene kilden for hemmelighetsdeteksjon (`modules/core/test/wpci0-secret-sink.test.ts` pinner paritet).

## 4. Oppgavefamilier (baseline)

Listen er LUKKET og bevisst utvidbar (en ny familie, jobb eller kilde krever en endring i `packages/contracts/src/task-family.ts`, en test og en eierbeslutning). `classifyTaskFamily` er ren og deterministisk, og `UNKNOWN` er et gyldig svar: en fakta-kombinasjon uten regel gir `UNKNOWN`, aldri en gjetning.

| Familie | Risikotak | Læringsberettiget | Eier | Kilder |
|---|---|---|---|---|
| `scheduled.briefing` | A | ja | `core.tool-gateway` | table:scheduler_state |
| `scheduled.maintenance` | B | nei | `core.tool-gateway` | table:scheduler_state |
| `agent.readonly` | A | ja | `core.tasks` | table:tasks |
| `agent.mutating` | D | nei | `core.tasks` | table:tasks |
| `tool.read` | A | ja | `core.tool-gateway` | table:tool_executions |
| `tool.write_reversible` | B | nei | `core.tool-gateway` | table:tool_executions |
| `conversation.turn` | A | ja | `core.conversation` | table:messages, event:CorrectionReceived |
| `situation.omission` | A | ja | `ua.situations` | table:situation_signal_log, event:ObservationDeferred |
| `incident.lifecycle` | D | nei | `ua.incidents` | table:incidents, event:IncidentOpened |
| `commitment.tracking` | B | nei | `jx.commitments` | planned:jx.commitments, event:CommitmentClosed, event:ReminderMissed |

Reglene (alle fail-closed; D-378): `learning_eligible` er STANDARD false og er true bare for fem familier med risikotak A. Helse- og gjesterom, økonomi- og helseverktøy, økonomijobber, `SECRET_RESTRICTED` og begrenset innhold blokkerer læring uansett familie; manglende eller ugyldig sensitivitet er ikke læring. En ukjent eller ugyldig familie er `UNKNOWN`. Blokkeringsårsakene returneres som en lukket liste (`learning_blocks`), og avgjørelsen har aldri sideeffekter.

## 5. Kilde- og oppbevaringskart

Kartet sier, for hver kilde læringslaget kan lese, hvilke kolonner som er scope, refs og lukkede features (lesbare), og hvilke som er rått innhold (aldri kopiert). Kolonner som ikke står på listene er IKKE lesbare (standard avslag). Regelen er alltid: refs og lukkede features, aldri rå nyttelast. Vinduene under er DAGENS oppbevaring (verifisert mot koden), ikke en anbefaling: å sette dem er en eierbeslutning (E2 #6, åpen).

| Kilde | Eier | Oppbevaring i dag | Sletteflate | Familier |
|---|---|---|---|---|
| `tool_executions` | `core.tool-gateway` | 180 d | append_only_debt | tool.read, tool.write_reversible |
| `messages` | `core.conversation` | ingen automatisk sletting (eierbeslutning) | plan_row | conversation.turn |
| `situation_signal_log` | `ua.situations` | 30 d | plan_row | situation.omission |
| `incidents` | `ua.incidents` | ingen automatisk sletting (eierbeslutning) | plan_row | incident.lifecycle |
| `scheduler_state` | `core.tool-gateway` | 90 d | not_tenant_scoped | scheduled.briefing, scheduled.maintenance |
| `tasks` | `core.tasks` | ingen automatisk sletting (eierbeslutning) | operational_debt | agent.readonly, agent.mutating |
| `events` | `core.ledgers` | ingen automatisk sletting (eierbeslutning) | append_only_debt | - |
| `jx_commitments` | `jx.commitments` | ingen automatisk sletting (eierbeslutning) | planned | commitment.tracking |

Konsekvens for CI1a/CI1b: `situation_signal_log` (30 dager) og `tool_executions` (180 dager) forsvinner før en lærings­syklus kan trenge dem; læringslaget må lagre stabile refs og lukkede features før raden forsvinner. `modules/core/test/wpci0-source-map.test.ts` holder kartet i takt med migrasjonene, programindeksen, oppbevaringskoden og sletteplanen (`modules/erasure/src/plan.ts`).

## 6. Fase- og portvakt

`ciPhaseReadiness(fase, portstatus, fingeravtrykk)` svarer ALLTID `activation_decision: false` (typen er literalen `false`): den kan bare si «klar for eierens beslutning» og liste det som mangler. Bare porten med eksakt status `PASS` teller; en kontraktendring (fingeravtrykket stemmer ikke med evidensens øyeblikksbilde) degraderer en ellers klar fase; manglende opplysning om fingeravtrykk er ikke «klar». Avhengigheter følger forutgående faser transitivt. Ingen fase krever G09 (læringslagets egen port).

| Fase | Skjerv | Oppstrøms-porter | Høyeste atferd | Oppstrøms-komponenter |
|---|---|---|---|---|
| CI-0 | `ci.contracts` | G01, G02 | none | 2 |
| CI-1 | `ci.experience-ledger` | G04, G05, G08 | passive | 11 |
| CI-2 | `ci.human-knowledge` | G04, G08 | passive | 3 |
| CI-3 | `ci.skill-learning` | G06, G07 | passive | 4 |
| CI-4 | `ci.consolidation` | G06, G08, G16 | passive | 2 |
| CI-5 | `ci.practice` | G06, G12 | sandbox_only | 3 |
| CI-6 | `ci.skill-learning` | G04, G06 | evidence_only | 3 |
| CI-7 | ingen skjerv | G05, G08 | data_context_live | 0 |
| CI-8 | `ci.consolidation` | G06, G08, G10, G11 | evidence_only | 4 |
| CI-9 | `ci.recall-unlearning` | G04, G06, G07 | evidence_only | 4 |
| CI-10 | `ci.relational-learning` | G05, G06, G08 | evidence_only | 4 |
| CI-11 | ingen skjerv | G04, G06, G12 | simulation_only | 0 |

`modules/core/test/wpci0-phases.test.ts` sjekker tabellen mot programindeksen (hver port og komponent finnes; hver `ci.*`-skjerv har avhengigheter som dekker fasene den bygger, med minst fasens minsteversjoner) og at INGET læringsflagg (`JARVIS_LEARNING_*`, `JARVIS_RELATIONAL_LEARNING_*`, `JARVIS_CI_*`) står påslått i compose-filer, `service-env.mjs`-standardverdier eller `.env.example`. Live gjenbruk (CI-7) er begrenset til data- og kontekstnivå (aldri kode, prompt eller policy) og krever en navngitt eierbeslutning.

## 7. Negative eierskaps- og autoritetsvakter

`packages/contracts/test/wpci0-ownership-guards.test.ts` (med `wpci0-ownership-lib.ts`) har seks regler, hver med en repo-vakt som aktiveres automatisk når en `ci.*`-skjerv får kode eller tabeller, og en selvtest som viser at regelen feller en forbudt skjerv eller kodefil (uten selvtesten ville «ingen funn» vært sant også med en ødelagt regel):

1. Ingen `ci_*`-tabell eller -kolonne bærer ACTIVE-tilstand (PGA-regelen `no_active_state` er uendret; `manifestWeakenings` feller enhver svekkelse).
2. Kode under en `ci.*`-komponent importerer aldri policy-skriveflaten, eierkontrollene, verktøygatewayens interne deler, selvmodifikasjon, hvelv-/credential-moduler eller leverandør-SDK (importgraf med TypeScript-parseren; kommentarer og strenger teller ikke; beregnede spesifikatorer er brudd).
3. Ingen `ci.*`-tabell har kolonner for credential, secret, policy, authority, tak eller kill-switch.
4. Ingen `ci.*`-komponent eier tabell, hendelse eller fil som tilhører JX, EV, EX eller MC (skannerens `*_multi_owner`).
5. Bruk av `ev_capability_id` krever en avhengighet til `ev.capability-registry` (ett evneregister).
6. `max_action_class` for `ci.*` er `none` eller `A`.

## 8. Akseptansekart

`config/learning/acceptance-map.json` har én rad pr DoD-rad (`DOD-01..22`) og pr App C-rad (`APPC-01..15`): `id`, egen kort etikett, `kind`, `owner_wp`, medeiere, `gate` (G-id), `test_ref` (null til eier-WP har levert en test), `status` (OPEN, PASS, FAIL), `evidence_ref` og en kort merknad. Etikettene er egne korte navn, ikke plantekst.

**Status: DoD PASS 0 av 22; App C PASS 0 av 15.** Raden skifter først status når en eier-WP har levert testen og en evidensfil er registrert. `packages/contracts/test/wpci0-acceptance-map.test.ts` håndhever: antallet er pinnet (22 og 15, fast rekkefølge), hver rad har en kjent eier-WP og en port som finnes i `config/program/gates`, `test_ref` er null eller en eksisterende testfil med `it()`/`test()`-kall, en OPEN-rad bærer ingen evidens, og en PASS krever PGA-evidens (`evidence_ref` etter skjemaet i programindeksen: fil under `docs/evidence`, hash som stemmer, ingen svakheter i toppteksten, minst ett bundet komponent-fingeravtrykk og et fingeravtrykk som ikke er endret siden). En CI-eier må ha planlagt arbeid (`pending_work`) i en `ci.*`-skjerv.

Slik snur en eier-WP en rad: lever testen, sett `test_ref`, registrer evidensen med `ops/acceptance/record-evidence.mjs`, fyll `evidence_ref` og sett `status` til PASS i samme endring; vakten feller alt som mangler. Radene som i dag har en `test_ref` (vakter CI0 selv har levert, og duplikatskanningen i programindeksen) er likevel OPEN: evidens er ikke registrert, og ekte læringskode finnes ikke å prøve mot.

## 9. D-CI-alias

Planens beslutninger heter `D-CI-nn` (HF6 §21); repoets beslutningslogg bruker `D-nnn`. Regel: (1) en bygger tildeler aldri et `D-nnn` til en `D-CI-nn`; leaden gjør det; (2) en referanse i kode og dokumenter skrives `D-CI-nn` og omskrives ikke uten en rad her; (3) «Repo-D» peker på en EKSISTERENDE repo-beslutning bare når den dekker samme tema (beslektet, ikke identisk); «-» betyr ingen repo-beslutning ennå; (4) tabellen har kun id og stikkord, aldri plantetekst.

| D-CI | Stikkord | Repo-D | Berører CI0 |
|---|---|---|---|
| D-CI-01 | læringslag, ikke ny sannhetskilde | D-64 | ja |
| D-CI-02 | transport eies av kjernen | D-504 | ja |
| D-CI-03 | daglig jobb kan la være | - | nei |
| D-CI-04 | utfall krever verifisert bevis | - | ja |
| D-CI-05 | kryss-organisasjon: standard avslag | - | ja |
| D-CI-06 | uforanderlig evidens, aktivering hos EV | - | ja |
| D-CI-07 | import via karantene | - | nei |
| D-CI-08 | korreksjonskonflikt: stige-regel | - | nei |
| D-CI-09 | unnlatelser er erfaringer | - | ja |
| D-CI-10 | korreksjon i økt er erfaring | - | ja |
| D-CI-11 | menneskelig kunnskap krever kilde og samtykke | - | nei |
| D-CI-12 | relasjonell læring per person | - | nei |
| D-CI-13 | læringsbudsjett etter verdi og risiko | - | nei |
| D-CI-14 | bruk eksisterende styringsflate | - | nei |
| D-CI-15 | finjustering valgfri, porter først | - | nei |
| D-CI-16 | tilbakekall følger avhengighetsgrafen | - | nei |
| D-CI-17 | handel og sikkerhet: domenepakker | - | nei |
| D-CI-18 | plankonflikt: eierbeslutning før live | D-397 | ja |
| D-CI-19 | ett evneregister (EV-18) | - | ja |
| D-CI-20 | JX eier forpliktelse og effekt | - | ja |
| D-CI-21 | eier kan stoppe relasjonell læring | - | nei |
| D-CI-22 | kommunikasjonsforslag, EV eier personlighet | - | nei |
| D-CI-23 | finjustering først etter platå | - | nei |
| D-CI-24 | styring absorbert i planen | - | nei |
| D-CI-25 | maskinlesbart register over komponenter | D-498 | ja |
| D-CI-26 | én observerbarhetsgrunnmur | - | nei |
| D-CI-27 | ende-til-ende korrelasjon med versjoner | D-504 | ja |
| D-CI-28 | ferdig arkitektur er ikke operativ | D-498 | ja |

Utover D-CI styrer disse repo-beslutningene arbeidet: D-41 (eierens connector-kapabilitet), D-64 (kjerne og adapter), D-378 (helse og økonomi er `SECRET_RESTRICTED`), D-397 (ingen autonom selvmodifikasjon), D-496 og D-497 (bygg alt, stående fullmakt).

## 10. Hva CI0 IKKE beviser

- At noen produsent faktisk sender en hendelse: bare `TaskCompleted` og `CorrectionReceived` har en produsentkontrakt (DX1), og ingen av dem sendes av kjørende kode. De 15 andre konsument-minimumene har ingen produsentkontrakt ennå (status `planned`); de to HF6-produserte hendelsene har bare HF6s egen kontrakt, og verken JX eller EV-4 har skrevet sin konsumentside.
- At læringslaget fungerer, lærer eller forbedrer noe: det finnes ingen læringskode, ingen `ci_*`-tabell og ingen migrasjon. Alle DoD- og App C-rader er OPEN.
- At oppbevaringsvinduene er riktige: de er dagens, og eierbeslutningen (E2 #6) er åpen.
- At oppgavefamilielisten er riktig for eieren: den er en minimal, lukket baseline (E2 #7, åpen).
- At vaktene feller reell kode: i dag finnes ingen `ci.*`-kode eller -tabeller, så vaktene har bare selvtester som bevis. De aktiveres automatisk når kode kommer.
- At en port er bestått: ingen port står som PASS; ingen fase kan derfor være «klar for eierens beslutning».
- Ingenting er målt mot NAS eller en ekte leverandør (NOT VERIFIED).

## 11. Rollback

Pakken er additiv og ren: ingen migrasjon, ingen flagg, ingen kjøretidskobling. Rollback er ren sletting (eller `git revert` av flettingen): fjern de tre kontraktfilene og de tre eksportlinjene i `packages/contracts/src/index.ts`, `config/learning/acceptance-map.json`, skjerven `config/program/components/ci.contracts.json`, testfilene `packages/contracts/test/wpci0-*` og `modules/core/test/wpci0-*` (inkludert `modules/core/test/fixtures/wpci0-flag-scan.ts`), og denne runbooken; tilbakestill `dependencies` og `pending_work` i de syv øvrige `ci.*`-skjervene; kjør deretter `node --experimental-transform-types packages/contracts/scripts/program-index.ts fingerprint core.contracts --write --bump minor` så kontraktfingeravtrykket følger barrelen. Ingenting annet avhenger av pakken.

## 12. Kommandoer

```
pnpm exec vitest run packages/contracts/test/wpci0-*.test.ts modules/core/test/wpci0-*.test.ts
node --experimental-transform-types packages/contracts/scripts/program-index.ts report
node --experimental-transform-types packages/contracts/scripts/program-index.ts fingerprint
```

`report` skal ikke gi NYE funn utover baselinen; `fingerprint` skal ikke melde avvik for `ci.contracts` og `core.contracts`.

## 13. NOT VERIFIED, DEFERRED og BLOCKED

- NOT VERIFIED: alt som krever kjøretid, NAS eller en ekte leverandør (ingenting av det er koblet).
- DEFERRED: konformitetstester for de 15 andre konsument-minimumene (den som flettes sist legger dem, når produsentkontrakten finnes; `ExpertVersionRecalled` er så langt bare dekket for årsaksordforrådet); en `ci.*`-skjerv for CI-7 og CI-11; binding av `ci.contracts` til G09; kontrakter for `ScopeChanged` og relasjonsforslag (ikke i App B).
- BLOCKED: ingenting er blokkert av en ekstern aktør. Eierbeslutninger som er åpne: oppbevaring (E2 #6), oppgavefamilier (E2 #7), modellflate for læringslaget (E2 #9).
