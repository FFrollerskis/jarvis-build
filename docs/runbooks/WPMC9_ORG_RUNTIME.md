# WP-MC9: agent-runtime per organisasjon og miljø (HF3 MC-9), del a: org-runtime-kjernen og fan-out i sveipene

**Tilstand: BUILT_UNWIRED (del a, 2026-12-17).** BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES SOM RUNTIME-ROLLEN - IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.
Branch `claude/wp-mc9-org-runtime`. Ingen migrasjon, ingen ny tabell, rute eller verktøyhandling. `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen leverandør, ingen SDK, ingen ny pakke (D-64 uberørt; registeret er `JARVIS_CANONICAL`).
Del a alene gjør ingenting i drift: ingen prosess installerer en runtime før del b kobler `apps/api/src/org-runtime-wiring.ts` inn i api og worker. Alt er `DORMANT` bak `JARVIS_MC_PER_ORG_FANOUT` (standard `off`). Del b, c og d (wiring, jobbkontrakt v2, plattformgrense, direkte skrivere) er IKKE bygget her.
Statusord: BUILT_UNWIRED / DORMANT / NOT VERIFIED / DEFERRED / PARTIAL.

## 1. Oversikt (del a)

| Krav | Status | Kode | Test |
|---|---|---|---|
| A1 kontrakt: flagg, kontekst, sveipradform, lukkede koder | BYGGET | `packages/contracts/src/org-runtime.ts` | `wpmc9-org-runtime` (contracts) |
| A2 kjerne: ambient org-kontekst, avgjørelse, planlegger, installasjon | BYGGET (UWIRED) | `modules/core/src/org-runtime/{scope,decision,facts,timebox,planner,install,index}.ts` | `wpmc9-scope`, `wpmc9-decision`, `wpmc9-install`, `wpmc9-planner`, `wpmc9-planner-db`, `wpmc9-facts`, `wpmc9-facts-timeout`, `wpmc9-facts-timeout-db` (core) |
| A3 sveipregisteret som data (23 rader) | BYGGET | `modules/core/src/org-runtime/sweep-registry.ts` | `wpmc9-registry` (core), `wpmc9-guards` (api) |
| A4 avgjørelsestabellen (hver celle) | BYGGET | `modules/core/src/org-runtime/decision.ts` | `wpmc9-decision`, `wpmc9-planner-db` |
| A5 adopsjon i 22 filer / 23 funksjoner | BYGGET (UWIRED) | se §4 | `wpmc9-fanout` (api; 23 sveip x 8 scenarioer, pluss den lette vision-kjøringen via kjøretiden), `wpmc9-embedding-local` (api), `wpmc9-jumps` (api; romlistingsfeil i de sju sveipene der en `continue` ble til `return`), `wpmc9-guards` (api), de 34 eksisterende sveiptestfilene uendret |
| A6 kjøretidsrevalidering av `PCF-3-02` | BYGGET (UWIRED) | `planner.ts` (`findExternalOwnerTenants`), `facts.ts` | `wpmc9-planner`, `wpmc9-planner-db`, `wpmc9-fanout` |
| A7 vakter og dette dokumentet | BYGGET | `apps/api/test/wpmc9-guards.test.ts`, `apps/api/test/support/org-runtime-ast.ts` | `wpmc9-runbook` (api) |
| B wiring i api og worker, flagget i compose og `.env.example`, `JARVIS_ENV`-krav | NOT_BUILT (del b) | - | - |
| C jobbkontrakt v2, port i ToolGateway, secret-ref-liste per jobb | NOT_BUILT (del c) | - | - |
| D direkte skrivere for en org uten skrivetilgang (webhook, chat, minne) | NOT_BUILT (del d) | - | - |

## 2. Hva som er koblet, og hva som IKKE er det

- **Koblet i del a:** hver av de 23 fan-out-funksjonene kaller to gjennomgangshjelpere fra `@jarvis/core`: `sweepTargets(navn, () => listXTenantIds(pool, 200))` (tenantlisten) og `inOrgRuntime(navn, tenantId, async () => { ... })` (kroppen per tenant). Uten en installert runtime er begge RENE gjennomganger: listen er uendret og kroppen kjører uendret. **Flagg AV (eller del b ikke på plass) = byte-identisk oppførsel**; det er bevist av scenarioet «uten runtime» i `wpmc9-fanout` og av at de 34 eksisterende sveiptestfilene kjører uendret mot de adopterte filene.
- **IKKE koblet:** `installOrgRuntime` kalles ingen steder i produksjonskode (vakt i `wpmc9-guards`: kun `apps/api/src/org-runtime-wiring.ts`, som opprettes i del b, kan kalle den; ikke `main.ts`, `worker-main.ts` eller `gateway.ts`). `main.ts` er ikke endret: ingen `DailyScheduler`-blokk flyttes, og det finnes ingen ny.
- **Per prosess:** api = ikke koblet; worker = ikke koblet; voice-gateway og andre = ikke berørt.

## 3. Modellen

- **`OrgRuntimeContext`** (`packages/contracts/src/org-runtime.ts`): ÉN org (`tenant_id`), ÉT miljø (`dev|staging|prod|recovery`), jobbklasse, `job_id` (= sveipnavnet) og ÉT kapabilitetssett (`capability.sweep`, `connector_ids`, valgfri `secret_ref_ids`). Konteksten er en `AsyncLocalStorage` (`modules/core/src/org-runtime/scope.ts`), satt KUN av `inOrgRuntime` rundt kroppen for nøyaktig én tenant og aldri lekket ut av iterasjonen (`enterWith` brukes ikke). Selve kontekstinngangen `runInOrgRuntime` er INTERN (fiksrunde 1, F4): `@jarvis/core` eksporterer den ikke (navngitt eksportliste i `modules/core/src/org-runtime/index.ts`, ikke `export *`), og en vakt i `wpmc9-guards` feller all bruk i produksjonskode utenom de to kallene i `inOrgRuntime` (install.ts); testene importerer den direkte fra `scope.ts`. `currentOrgRuntime()` gir en frosset kopi. Å gå inn i en ANNEN tenant fra innsiden kaster `org_runtime_nested_org`; samme tenant beholder den ytterste konteksten. Del a leser konteksten kun i testene; del b/c kobler den til ToolGateway og vault.
- **To håndhevingspunkter, én avgjørelse:** `sweepTargets` snevrer LISTEN inn (kun `enforce`; aldri utvidet: planen er en delmengde av den gamle katalogen i samme rekkefølge), og `inOrgRuntime` tar SAMME avgjørelse én gang til per iterasjon (listen kan være 30 s gammel). Begge bruker den rene funksjonen `decideSweepTarget` og én felles cache. `wpmc9-fanout` pinner begge: uten cache leses en tenant som tas med to ganger (liste + iterasjon), og scenarioet «utdatert liste» (B blir ekstern etter listingen) viser at det andre punktet stopper kroppen uten feil og uten resultatrad.
- **Modus:** `observe` endrer ALDRI et utfall (hele den gamle listen, kroppen kjører med kontekst, resultatet er byte-likt uten runtime; en feil i selve kroken svelges og loggføres med kode). `enforce` svelger ingenting: en tenant som ekskluderes av policy fjernes fra listen og kroppen kjører ikke (ingen feil, ingen resultatrad, ikke talt i `attempted`); en tenant hvis fakta ikke lar seg lese står igjen i listen og feiler per iterasjon med den typede feilen `org_facts_unavailable`, som sveipets EGET `catch` bokfører (D-442: dagen regnes ikke som fullført, nytt forsøk).
- **Fakta** leses per tenant under RLS som runtime-rollen (`PgOrgFactsReader`: `tenants.kind`, `organizations`), og tilkoblinger med MC6a sin EGEN leser og avgjørelse (`readRegistryForCall` + `decideFromRegistryRead`, klasse A, `person_id: "system"`, prosessmiljøet). Lesefeil kastes og blir `unavailable` (fail closed); aldri «ingen funn». Cache: standard 30 s, høyst 60 s, 2048 oppføringer per cache (FIFO), `0` = ingen cache; ingen timer.
- **Tidsgrenser på faktalesingene (fiksrunde 1, F1):** hver av de tre lesingene (`readOrg`, `readExternalOwnerTenants`, `readConnections`) har en YTRE grense, `ORG_FACTS_TIMEOUT_MS` (standard 5 s; injiserbar som heltall 1..60000 ms, ellers kaster konstruktøren `OrgFactsConfigError`), som også dekker ventetid på en pooltilkobling og alltid rydder timeren. Alle transaksjoner åpnes via en tidsboksed pool (`modules/core/src/org-runtime/timebox.ts`) der Postgres selv avbryter: `lock_timeout` er halve grensen (minst 1 ms) og `statement_timeout` hele, satt transaksjonslokalt rett etter `BEGIN`. Et tidsavbrudd er den typede feilen `OrgFactsTimeoutError` (`org_facts_timeout`; kun serverens egne avbrudd gjøres om til den) og behandles av planleggeren som enhver lesefeil: `unavailable` (fail closed; en tenant som ikke kan leses i tide står igjen i listen og feiler per iterasjon, aldri ekskludert uten grunn og aldri tatt med uten fakta). En injisert MC6a-leser (testene) bruker sin egen pool: der gjelder kun den ytre grensen. Testet i `wpmc9-facts-timeout` (core, uten database) og `wpmc9-facts-timeout-db` (core, ekte Postgres: lås holdt av en annen forbindelse, serveren avbryter, forbindelsen frigis); de små kontraktene i `PgOrgFactsReader` (ukjent relasjon, livssyklus og tenant-art kastes, miljøet valideres, `system` og klasse A mot MC6a) er låst i `wpmc9-facts` (core).

## 4. Sveipregisteret (A3) og hvordan et NYTT sveip legges inn

Registeret (`modules/core/src/org-runtime/sweep-registry.ts`) er FROSSET DATA: én rad per fan-out-funksjon (`run*ForAllTenants`), klassifisert ved å LESE sveipkoden og tjenesten den kaller; i tvil gjelder den STRENGESTE verdien. Jobbnavnet er det første strengargumentet i `new DailyScheduler(` i `apps/api/src/main.ts` og brukes som `job_id`. `vision-maintenance-sweep` er den ENE indirekte koblingen (blokken kaller `visionRuntime.fullMaintenance()`; lettvedlikeholdet kjører også hvert 15. minutt fra en `setInterval`).

| Jobbnavn | Funksjon | Katalog | Identitet | Credentials | Connectorer | Modell | Mottaker | Retensjon | Kobling |
|---|---|---|---|---|---|---|---|---|---|
| `finance-spend-integrity-sweep` | `runFinanceSpendIntegritySweepForAllTenants` | business | none | none | - | nei | org_internal | nei | direct |
| `stripe-payment-sync` | `runStripePaymentSyncForAllTenants` | business | none | owner_global | `stripe` | nei | org_internal | nei | direct |
| `vipps-payment-sync` | `runVippsPaymentSyncForAllTenants` | business | none | owner_global | `vipps` | nei | org_internal | nei | direct |
| `neonomics-sweep` | `runNeonomicsSweepForAllTenants` | business | none | owner_global | `neonomics` | nei | org_internal | nei | direct |
| `wallester-sweep` | `runWallesterSweepForAllTenants` | business | none | owner_global | `wallester` | nei | org_internal | nei | direct |
| `finance-reconcile-sweep` | `runFinanceReconciliationForAllTenants` | business | owner | owner_global | `fiken` | nei | owner | nei | direct |
| `business-open-loop-sweep` | `runOpenLoopSweepForAllTenants` | business | none | none | - | nei | org_internal | ja | direct |
| `business-weekly-brief` | `runBusinessWeeklyBriefForAllTenants` | business | owner | owner_global | `telegram` | nei | owner | nei | direct |
| `situation-sweep` | `runSituationSweepForAllTenants` | business | owner | owner_global | `telegram` | ja | owner | nei | direct |
| `business-events-sync` | `runBusinessEventSyncForAllTenants` | business | system | owner_global | `gmail`, `google_calendar` | nei | org_internal | nei | direct |
| `conversation-graph-sync` | `runConversationGraphSyncForAllTenants` | business | system | owner_global | `gmail` | nei | org_internal | nei | direct |
| `business-scoring-recalc` | `runScoringSweepForAllTenants` | business | none | none | - | nei | org_internal | nei | direct |
| `support-inbox-sync` | `runSupportInboxSyncForAllTenants` | business | system | owner_global | `gmail` | nei | org_internal | nei | direct |
| `growth-action-recommendation-sweep` | `runActionRecommendationSweepForAllTenants` | business | none | none | - | nei | org_internal | nei | direct |
| `location-retention-sweep` | `runLocationRetentionSweepForAllTenants` | all | none | none | - | nei | org_internal | ja | direct |
| `health-retention-sweep` | `runHealthRetentionSweepForAllTenants` | all | none | none | - | nei | org_internal | ja | direct |
| `vision-retention-sweep` | `runVisionRetentionSweepForAllTenants` | all | none | none | - | nei | org_internal | ja | direct |
| `vision-maintenance-sweep` | `runVisionMaintenanceSweepForAllTenants` | all | none | none | - | nei | org_internal | ja | indirect |
| `memory-retention-sweep` | `runMemoryRetentionSweepForAllTenants` | all | none | none | - | ja | org_internal | ja | direct |
| `memory-reembed-sweep` | `runMemoryReembedSweepForAllTenants` | all | none | none | - | nei | org_internal | nei | direct |
| `memory-resensitize-sweep` | `runMemoryResensitizeSweepForAllTenants` | all | none | none | - | nei | org_internal | nei | direct |
| `memory-profile-sweep` | `runMemoryProfileSweepForAllTenants` | all | none | none | - | nei | org_internal | nei | direct |
| `tool-ledger-reconcile` | `runLedgerReconcileForAllTenants` | all | none | none | - | nei | org_internal | nei | direct |

Katalog: `business` = `listBusinessTenantIds` (MC2-livssyklusfilteret gjelder når det er installert), `all` = `listAllTenantIds` (personlige tenanter er med). **Hva `uses_model` betyr (fiksrunde 1, F3):** MODELLEGRESS, altså at innhold sendes til en modell (LLM). En LOKAL-KUN embedding er ikke det, så de to sveipene som bruker en slik er `uses_model: false` og org-interne: `memory-reembed-sweep` kaller `assertLocalEmbedding` (`modules/memory/src/embedding.ts`) som første setning og stopper en sky-leverandør før noen tenant leses; `vision-maintenance-sweep` fyller vektorer kun i den FULLE kjøringen og kun gjennom en lokal-kun leverandør (`VisionEmbeddingService`; kjøretiden slår ellers av vektorene med `vision_embeddings_disabled`), mens den LETTE kjøringen (hvert 15. minutt) rører ingen embedding. Det er en bevisst omklassifisering (lead-beslutning under D-497, etter review A), ikke en svekket vakt: begge veiene feiler lukket for en sky-leverandør, bevist i `wpmc9-embedding-local`. Forbehold: lokalitet er leverandørens deklarerte egenskap pluss eierens oppsett, og endepunktets privathet kontrolleres ved oppstart kun med `JARVIS_LOCAL_MODEL_URL_GUARD=on` (standard av); NOT VERIFIED mot en ekte konfigurasjon. Kun `memory-retention-sweep` (LLM-kallet `summaries.generateDaily`) og `situation-sweep` (valgfri modellassistanse) er `uses_model: true`. Øvrige klassifiseringer som avviker fra byggeordrens antakelse «org-internt» (alle funnet ved å lese koden): `situation-sweep` er også eier-bundet; `business-open-loop-sweep` er et retensjonssveip (produktbruk slettes etter 400 dager); `finance-reconcile-sweep` og `business-weekly-brief` er eier-bundne (varsel/brief til eierens Telegram med eierens identitet). Ingen sveip er `per_org` i dag: all leverandørbruk går via ETT globalt eier-tilkoblet credential-sett.

**Ikke fan-out (5 av 28 `DailyScheduler`-blokker i `main.ts`; hver med en begrunnelse i `NON_FANOUT_SCHEDULER_JOBS`):** `daily-brief`, `evolution-radar-sweep`, `operational-retention-sweep`, `policy-decision-retention-sweep`, `connector-health-sweep`.

**Inventar over øvrige kallere av tenantkatalogene.** Alle produksjonskall til `listBusinessTenantIds`/`listAllTenantIds` (og rå SQL mot `jarvis_list_*tenant*`) går enten gjennom `sweepTargets(` eller står på den begrunnede tillatelseslisten `CONTROL_PLANE_ALLOWLIST` i `apps/api/test/wpmc9-guards.test.ts` (13 oppføringer: kontrollplan, identitet, gjenoppretting, oppstartsvakter, vaktbikkje, tilbakekalling; hver med klasse og begrunnelse). De skal IKKE snevres inn av MC9 (tilbakekalling må nå alle org-er). En NY kaller feller testen. Funn utover byggeordren: `modules/core/src/services/recovery-service.ts` og `recovery-contact-service.ts` kaller `jarvis_list_all_tenant_ids` med rå SQL (kontrollplan-tikk).

**Slik legger du inn et nytt sveip:** (1) skriv funksjonen som `run<Navn>ForAllTenants` og la den hente tenantene med `await sweepTargets("<jobbnavn>", () => listXTenantIds(pool, 200))`; (2) pakk kroppen per tenant i `await inOrgRuntime("<jobbnavn>", tenantId, async () => { ... })`; (3) sveip uten eget `try` rundt kroppen: `try { const run = await inOrgRuntime(...); if (!run.ran) continue; } catch (err) { failures?.record(tenantId, err, "org_runtime") }` med `orgRuntimeFailure(err)` (den typede runtime-feilen bokføres, alt annet kastes videre uendret); (4) legg raden i `ROWS` i `sweep-registry.ts` (alle felt; `SweepName` er en literal-union, så en skrivefeil feller typecheck); (5) la `DailyScheduler`-blokken i `main.ts` bruke SAMME jobbnavn som første argument; (6) kjør `wpmc9-guards` (23 funksjoner = 23 rader; hvert sveip navngir seg selv i begge hjelperne; ingen tenantoppslag utenfor `sweepTargets` uten begrunnet tillatelsesliste) og legg et tilfelle i `wpmc9-fanout`; (7) oppdater tabellen over (`wpmc9-runbook` feller dokumentet hvis den avviker fra registeret).

**Hva som fanger hva (fiksrunde 1, F6a; retter en feil i byggerrapporten):** et FJERNET `sweepTargets(` i en av de 23 funksjonene feller atferdstesten `wpmc9-fanout` ALENE, også for de tolv rene org-interne sveipene: uten `sweepTargets` bygger planleggeren aldri listen, så antallet faktalesinger per tenant stemmer ikke (en tenant som tas med leses to ganger, én gang når listen bygges og én gang i iterasjonen). Bevist i fiksrunde 1 med tre mutanter (de to sveipene som fikk kroppen tilbake for en ekstern org i F3, og ett av de ti opprinnelige) der KUN `wpmc9-fanout` ble kjørt. Vakten i `wpmc9-guards` feller det i tillegg. AST-vakten bærer altså ikke den dekningen alene: den er en snublewire OVER atferdstestene, og den ser bare det atferdstestene ikke kan se, nemlig et TILLEGG (en ny fan-out-funksjon, en ny tenant-oppramsing utenfor planleggeren eller en ny inngang til konteksten) som ingen test har valgt. Vaktene er navnebaserte og har kjente omgåelser (en dynamisk oppslagsstreng); atferdstestene er det som låser oppførselen.

## 5. Avgjørelsestabellen (A4; hver celle er testet i `wpmc9-decision`)

Prøverekkefølge (første treff gjelder). `external` og «uten profil» deler regelsettet; uten profil står `org_profile_missing` i stedet for den spesifikke koden.

| # | Betingelse | Utfall |
|---|---|---|
| 0 | fakta kan ikke leses | `unavailable` (feil; kroppen kjører aldri i `enforce`) |
| 1 | en ekstern org står i prosessens owner_tenants (A6) | ekskluder `external_tenant_in_owner_tenants` fra ALLE sveip |
| 2 | personlig tenant (ikke business) uten org-profil, eller med NØYAKTIG `owner_controlled` | ta med, uendret (aldri V3). En personlig tenant med enhver ANNEN profilrad (`external` eller en ukjent relasjon: inkonsistente data, ingen kjent vei lager den) følger de eksterne reglene i rad 4-9, med de spesifikke kodene |
| 3 | `owner_controlled` | ta med som i dag (D-41); unntak V3: sveip med `connector_ids` og `JARVIS_MC_CONNECTIONS` på (`observe`/`enforce`) følger MC6a (klasse A, `system`): ikke lest = `unavailable`, avslag = `connection_not_usable`, `legacy`/`allow` = ta med |
| 4 | `external` eller ingen profil, `identity = owner` | `external_org_owner_identity` |
| 5 | `audience = owner` | `external_org_owner_audience` |
| 6 | `uses_model` (modellegress; en lokal-kun embedding er det ikke, F3) | `external_org_model_egress_unsettled` (til MC6b) |
| 7 | `credentials = owner_global` | `external_org_shared_credential` |
| 8 | `credentials = per_org` uten en registrert og brukbar EGEN rad i prosessmiljøet | `external_org_no_own_connection` (ingen sveip er `per_org` i dag; regelen er bevist med en syntetisk registerrad) |
| 9 | ellers (rene org-interne vedlikeholdssveip) | ta med |

Kun NØYAKTIG `owner_controlled` får den slappe stien (V3); en ukjent verdi behandles som ekstern (fail closed). **Livssyklus (`suspended`, `offboarding`, `delete_pending`) er bevisst IKKE en del av avgjørelsen:** MC2-filteret for business-katalogen står urørt, og alle-katalogen endres ikke for eierkontrollerte org-er (lead-beslutning under D-497, §10 Q1: forblir slik i del a, `PARTIAL`; tas i del c).

**En ekstern org (og en org uten profil) får disse tolv sveipene:** `finance-spend-integrity-sweep`, `business-open-loop-sweep`, `business-scoring-recalc`, `growth-action-recommendation-sweep`, `location-retention-sweep`, `health-retention-sweep`, `vision-retention-sweep`, `vision-maintenance-sweep`, `memory-resensitize-sweep`, `memory-profile-sweep`, `memory-reembed-sweep`, `tool-ledger-reconcile`. **De øvrige 11 får den IKKE** (kode for en `external` org; en org uten profil får `org_profile_missing`):

| Sveip | Kode |
|---|---|
| `finance-reconcile-sweep` | `external_org_owner_identity` |
| `business-weekly-brief` | `external_org_owner_identity` |
| `situation-sweep` | `external_org_owner_identity` |
| `stripe-payment-sync` | `external_org_shared_credential` |
| `vipps-payment-sync` | `external_org_shared_credential` |
| `neonomics-sweep` | `external_org_shared_credential` |
| `wallester-sweep` | `external_org_shared_credential` |
| `business-events-sync` | `external_org_shared_credential` |
| `conversation-graph-sync` | `external_org_shared_credential` |
| `support-inbox-sync` | `external_org_shared_credential` |
| `memory-retention-sweep` | `external_org_model_egress_unsettled` |

RT4 lukkes dermed som «ingen ekstern org sveipes med eierens credentials eller identitet» (ikke som «en ekstern org får egne connector-sveip»: det krever tenant-parametriserte credential-leverandører, `DEFERRED`). RT5 (ukebriefen): kroppen kjører ikke for en ekskludert org, så `generateWeeklyBrief` leser aldri orgens data (bevist på pool-nivå i `wpmc9-fanout`).

## 6. Flagg, moduser og aktiveringsrekkefølge

- **`JARVIS_MC_PER_ORG_FANOUT`** (leses ÉN gang per prosess av wiring-modulen i del b; EKSAKT streng uten trim): usatt, tom streng eller `off` = AV; `observe`; `enforce`. En ukjent verdi er en OPPSTARTSFEIL (`per_org_fanout_mode_invalid`; aldri en stille `off` og aldri en stille `enforce`). PÅ krever en gyldig `JARVIS_ENV` (`dev|staging|prod|recovery`): `per_org_fanout_environment_missing` / `per_org_fanout_environment_invalid`. Meldingene bærer kun koden, aldri verdien. Variabelen står ennå IKKE i `infra/local/service-env.mjs`, compose eller `.env.example` (del b).
- **Aktiveringsrekkefølge (når del b er på plass):** (1) **kjør bakfyllingen før `enforce`**: hver business-tenant må ha en organisasjonsprofil (MC2-bakfyllingen `161_org_profile_backfill.sql` / eier-CLI), ellers er eierskapet UKJENT og tenanten mister de 11 sveipene over (V4, bevisst strengere enn MC2); (2) `observe` først: les `org_runtime.would_exclude` (kun sveipnavn og kode) og kontroller at kun de forventede org-ene ville blitt ekskludert; (3) `enforce`. **Aldri for en ekstern org før eierens punkter er gjort** (D-Q2: avtale/DPA, NAS-kjøring, ekte ekstern org); del a slår ikke på noe for en ekstern org. **I tillegg (lead-beslutning under D-497, fiksrunde 1): ingen ekstern org aktiveres før MC6b (AI-egress-policy per org) er landet, eller en modellfri konsolideringsvariant av `memory-retention-sweep` finnes.** Ellers får en ekstern org aldri konsolidert sine gamle episodiske minner i `enforce` (§8): det er det eneste retensjonssveipet den mister. **Og (delta-review, LOW-1): vakten `JARVIS_LOCAL_MODEL_URL_GUARD` skal være PÅ og verifisert mot det faktiske embedding-endepunktet før første ekstern org.** Etter fiksrunde 1 sender `memory-reembed-sweep` og `vision-maintenance-sweep` orgens innhold til eierens embedding-endepunkt; kun vakten kontrollerer at endepunktet er lokalt (standard AV, se §9 `PARTIAL`).
- **Rollback:** sett `JARVIS_MC_PER_ORG_FANOUT` til tom eller `off` og start api og worker på nytt: ingen runtime installeres, og begge hjelperne er rene gjennomganger (byte-identisk). Ingen migrasjon eller data å rydde; revisjonsradene `org_runtime.*` blir stående (append-only). Jobbkontrakt v2 (del c) er ikke bygget her; når den lander gjelder: tøm eller fullfør v2-jobber før en eldre build tas i bruk.

## 7. Revisjon, logg, signal og koder

- **Revisjon** (`PgOrgRuntimeAuditSink`, via den ene skriveren `writeAudit`, i orgens EGEN tenant, `person_id: "system"`): `org_runtime.fanout_excluded` (`enforce`, `DENY`) og `org_runtime.would_exclude` (`observe`, `ALLOW`), `reason` = koden. Nyttelasten er nøyaktig `{mode, sweep, code, environment, retention}` og, for retensjonssveip, `retention_effect` (`not_run` / `would_not_run`) og en fast setning; aldri tenant-id, innhold eller verdier. Best effort: en feilet revisjon endrer aldri avgjørelsen. **Dedupe** i minnet per prosess + UTC-dag + type + sveip + tenant + kode (FIFO-tak 4096), kun etter en VELLYKKET skriving: `PARTIAL` (en ny prosess skriver en ny rad samme dag).
- **Logg:** én linje `org_runtime_fanout_planned` per sveip med kun antall (listet, tatt med, ekskludert, utilgjengelig, revisjon feilet). Ingen tenant-id.
- **Signal:** `external_tenant_in_owner_tenants` (A6; antall) via en port til MC13a-planet; standard er én logglinje. Prosessen STOPPES ikke her (MC2/MC7-oppstartsvaktene står urørt): et kjøretidsfunn gir signal og ekskludering, ikke prosessstopp (lead-beslutning under D-497, §10 Q2).
- **Ekskluderingskoder:** `external_tenant_in_owner_tenants`, `org_profile_missing`, `external_org_owner_identity`, `external_org_owner_audience`, `external_org_model_egress_unsettled`, `external_org_shared_credential`, `external_org_no_own_connection`, `connection_not_usable` (en POLICY-ekskludering: aldri en feil, aldri en rad i `failures`).
- **Feilkoder:** `org_facts_unavailable`, `org_runtime_nested_org`, `org_runtime_context_invalid`, `org_runtime_install_conflict`, `org_runtime_unknown_sweep` (kun den lukkede koden i meldingen).

## 8. Retensjon

Et ekskludert RETENSJONSSVEIP betyr at dataene IKKE konsolideres eller slettes etter policy for den orgen i det sveipet; revisjonsraden sier det i klartekst. For en ekstern org gjelder det KUN `memory-retention-sweep` (oppsummering FØR invalidering via modellkall; kan ikke deles uten å endre semantikken: meldt, ikke ombygget). `vision-maintenance-sweep` (utløp, gravsteiner og vektorfylling; den post-løkke-opprydningen av skriverester er ikke org-scopet) kjører også for en ekstern org etter fiksrunde 1 (F3): vektorfyllingen er lokal-kun og regnes ikke som modellegress (se §4). De fire øvrige retensjonssveipene (`business-open-loop-sweep`, `location-retention-sweep`, `health-retention-sweep`, `vision-retention-sweep`) er rene databasesletter og kjører også for en ekstern org. Konsekvensen i `enforce`: en ekstern orgs gamle episodiske minner konsolideres IKKE, før MC6b er landet eller en modellfri konsolideringsvariant finnes (`memory-retention-sweep` er den eneste org-interne modellegressen). `operational-retention-sweep` og `policy-decision-retention-sweep` er SQL med faste gulv, ikke fan-out, og berøres ikke.

## 9. NOT VERIFIED, DEFERRED, PARTIAL

- **NOT VERIFIED:** alt mot NAS-en, mot ekte leverandører og mot en ekte ekstern org. Alt over er testet mot embedded Postgres med syntetiske tenanter og fakes for de ytre tjenestene.
- **DEFERRED:** egen Platform Plane-prosess og flytting av infra-verktøy (RT3, MC5a S9); produksjonskilde for maskinidentitet (`BLOCKED_EXTERNAL`); tenant-parametriserte credential-leverandører (ekstern org får derfor ingen connector-sveip: MC6b og connector-pakkene); AI-egress-policy per org (MC6b); break-glass for innsyn i en ekstern orgs innhold; krok fra avslag til sikkerhetshendelsesplanet (nå revisjon + strukturert logg); aktivering for en ekstern org.
- **PARTIAL:** dedupen av revisjonsradene er per prosess; `vision-maintenance-sweep` rydder skriverester utenfor org-løkka; kun `memory-retention-sweep` er et retensjonssveip en ekstern org mister (ved `enforce`); at en lokal-kun embedding ikke regnes som modellegress hviler på leverandørens deklarerte lokalitet og eierens oppsett (endepunktet kontrolleres ved oppstart kun med `JARVIS_LOCAL_MODEL_URL_GUARD=on`); `observe` sammen med `JARVIS_MC_CONNECTIONS` på lar V3 avslå (`would_exclude`), strengere enn MC6a sin observe-semantikk (endrer likevel aldri utfallet); livssyklus og `purgeStaleTempFiles` står utenfor avgjørelsen (§10 Q1 og Q7); revisjonsradene bærer ikke `task_id`/`session_id`/`trace_id` (§11). Øvrige avgrensninger og kravene til del b og c står i §11.

## 10. Lead-beslutninger etter reviewene (fiksrunde 1)

Byggerens sju nye spørsmål er avgjort av leadet etter to uavhengige reviews (lead-beslutning under D-497). Denne runbooken er ikke beslutningsloggen: beslutningene står her til leadet fører dem dit.

| Q | Spørsmål | Lead-beslutning under D-497 |
|---|---|---|
| Q1 | Livssyklus (`suspended`/`offboarding`/`delete_pending`) er ikke i avgjørelsen: eierkontrollerte org-er sveipes uendret. Skal retensjon fortsette og connector-sveip stoppe? | Forblir utenfor avgjørelsen i del a (`PARTIAL`); tas i del c. |
| Q2 | Et kjøretidsfunn av en ekstern tenant i `owner_tenants`: bare signal og ekskludering (bygget), eller stopp av prosessen som oppstartsvakten? | Signal og ekskludering, INGEN prosessstopp (begge reviewene var enige). Del b-krav: `enforce` nekter oppstart uten en tilkoblet signalmottaker, og den bufrede avgjørelsen gjenbrukes ved egress-grensen. Oppstartsvaktene beholdes uendret. |
| Q3 | Webhook til en org uten skrivetilgang (503; karantene-inntak krever tabell, migrasjon og slettedekning) | Del d. |
| Q4 | V4: en business-tenant uten org-profil regnes som ekstern i fan-out (strengere enn MC2). Skal `enforce` nekte oppstart ved manglende profiler? | Ja, som del b-krav: `enforce` nekter oppstart så lenge en business-tenant mangler org-profil (eller til `backfillOrgProfiles` er kjørt). |
| Q5 | En ekstern org mister `memory-retention-sweep` og `vision-maintenance-sweep` til MC6b: trengs en modellfri retensjonsvariant? | Avgjort i fiksrunde 1 (F3, §4): en lokal-kun embedding er ikke modellegress, så KUN `memory-retention-sweep` mistes. Ingen ekstern org aktiveres før MC6b eller en modellfri konsolideringsvariant finnes (§6). |
| Q6 | Revisjonsdedupe er per prosess og UTC-dag (en ny prosess skriver en ny rad); en DB-basert dedupe krever en migrasjon | Forblir `PARTIAL`; vurderes i del b/c. |
| Q7 | `purgeStaleTempFiles` etter vision-maintenance-løkken er ikke org-scopet | Forblir `PARTIAL`. |

## 11. Kjente avgrensninger og krav til del b og c

Alt her er generelt formulert med vilje (offentlig repo). Statusord: `PARTIAL` = bygget med en kjent avgrensning, `DEFERRED` = ikke bygget, med eier.

- **A6-omfang (`PARTIAL`):** kjøretidsrevalideringen dekker de 23 registrerte sveipene. Fire løkker over EIERENS tenantliste (ikke tenantkatalogen) ligger utenfor planleggeren: to i kommunikasjonsmodulen, én i worker-hjerteslaget og én varselvakt. Del b/c skal enten la A6 dekke dem eller dokumentere grensen eksplisitt.
- **Oppstartskonfigurasjon (del b-krav):** `perOrgFanoutMode` leser en ukjent verdi som `off`, mens `perOrgFanoutConfigProblems` gir koden. Del b skal ha ÉN funksjon som gir enten modusen ELLER problemene, fatalt ved feil, og aldri en modus uten kontroll. En tom `ownerTenants` skal ikke stille slå av A6. Wiring skal bekrefte at runtimen som er installert er den sveipene faktisk ser.
- **Konteksten utenfor en kjøring (del b/c-krav):** `currentOrgRuntime()` er `undefined` utenfor en kontekst, så en port som bruker den MÅ feile lukket når konteksten mangler. Timere, lyttere og late singletoner arver konteksten fra stedet de ble opprettet: porten leser konteksten ved selve kallet, aldri fra et bufret objekt.
- **Business-tenant uten profil:** mister sveipene i `enforce` (V4, §10 Q4).
- **Revisjon uten korrelasjon (`DEFERRED` til del b):** `org_runtime.*`-radene bærer ikke `task_id`/`session_id`/`trace_id`, fordi de er aggregater dedupet per prosess og dag, ikke per kall. Del b skal definere revisjonssemantikken; regel 4 (alt er merket) er `PARTIAL` for disse radene.
- **V3 ser kun sveipets egne `connector_ids`:** `finance-reconcile-sweep` oppgir `fiken`, men varsler også via Telegram. V3 gir en tidlig avvisning på det registeret oppgir, og `ConnectionAccessGate` nekter fortsatt ved selve kallet.
- **Utenfor omfanget:** `purgeStaleTempFiles` er ikke org-scopet (`PARTIAL`); skript utenfor `src/` skannes ikke av vaktene; livssyklus er utenfor avgjørelsen (§10 Q1).
- **Rolle og standardverdi:** standardverdien på `organizations`-raden og runtime-rollens skriverettigheter strammes inn i MC2/c.
- **Del b-krav fra begge reviewene:** (1) en oppstart med flagget PÅ gjennom den ekte komposisjonen (api og worker), ikke bare en enhetstest av wiring-modulen; (2) en wiring-test som FEILER når `installOrgRuntime`-linjen fjernes; (3) alarm på `audit_failed > 0` i `org_runtime_fanout_planned` og på `org_facts_unavailable`; (4) signalmottakeren er koblet FØR `enforce` kan slås på.
- **Embedding-endepunktet (del b-krav, delta-review LOW-1):** `assertLocalEmbedding` kontrollerer leverandørens DEKLARERTE lokalitet, ikke URL-en; kun `JARVIS_LOCAL_MODEL_URL_GUARD=on` kontrollerer endepunktet. Del b kan nekte `enforce` med en ekstern org så lenge vakten er av.
- **Injiserte lesere (del b-krav, delta-review LOW-3):** wiring injiserer aldri en `connectionReader` eller `facts` med egen pool: en slik leser får kun den ytre grensen (§3), og en avbrutt lesing kan holde en forbindelse til låsen slippes.
- **Negativ cache (`DEFERRED` til del b, valgfri; delta-review LOW-2):** kun vellykkede fakta caches. Under en vedvarende lås kan `plan()` bruke opp mot en halv tidsgrense per tenant og kall (lineær vekst med antall tenanter). Del b kan vurdere en kort negativ cache eller en kretsbryter etter første `org_facts_timeout` i en kjøring, og la signalet skille `org_facts_timeout` fra øvrige `unavailable`-årsaker.
