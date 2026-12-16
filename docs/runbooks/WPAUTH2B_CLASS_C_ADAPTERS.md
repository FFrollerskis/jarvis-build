# WP-AUTH2b: klasse C-adaptere, kapabilitetsaudit og dekningsstatus (runbook)

**Status:** bygget og testet lokalt (se §11), men **alt er `DORMANT`** (flagget `JARVIS_CLASS_C_PIPELINE` er AV som standard) og **`NOT VERIFIED`** mot ekte leverandører og NAS: ingen ekte GitHub-, Google-, Vercel- eller Slack-kall er gjort og ingen leverandør er kontaktet. Alle adaptere er kjørt mot fake-leverandører som følger de eksisterende svarformene, og mot de ekte domenetjenestene (embedded Postgres) i test. Leverandørdokumentasjonen i §7 er lest som WebSearch-sammendrag av de offisielle sidene 2026-12-16 (direkte sidelesing var ikke mulig: WebFetch ga ENOTFOUND for `developers.google.com`, `docs.github.com` og `vercel.com`, øvrige sider ble ikke forsøkt hentet direkte), så alle scope- og svarform-påstander er `NOT VERIFIED` mot ekte kontoer og må kontrolleres på nytt før `enforce`. Pipelinen, modusene (`off`, `observe`, `enforce`), audit-objektet `class_c` og rollback-reglene er uendret og står i [WPAUTH2A_CLASS_C.md](WPAUTH2A_CLASS_C.md); dette dokumentet beskriver KUN det AUTH2b la til. Med flagget AV (eller `off`) er alt atferdslikt `main` (differensialtestene `wpauth2a-flag-off-differential`, `wpauth2a-fix1-flagoff` og `wpauth2a-fix2-github-transport` er uendret grønne); `observe` endrer aldri et utfall. Beslutnings-id: D-526 (forslag; lead fører den i beslutningsloggen). Funn: JARVIS-014 del b og JARVIS-128 (forslag til status står i sluttrapporten). Ingen migrasjon.

Statusord: `WIRED` (koblet i api og worker) · `DORMANT` (koblet, men AV) · `PARTIAL` · `DEFERRED` · `NOT VERIFIED` (aldri «verifisert» uten kjørt artefakt) · `HARD_EXTERNAL_BLOCKER` (varsles til eieren, bygges ikke).

Regler som styrer arbeidet (CLAUDE.md): **D-41** (eier-tilkoblede integrasjoner bygges for maksimal nyttig leverandørkapabilitet: A til D er risikoklasser som styrer HVORDAN en handling utføres, aldri OM eieren har kapabiliteten; sovereign owner-modus er uendret) og **D-64** (Jarvis eier domenemodellen, tilstanden og resonneringen: tilstandsmaskinene, readback-kontraktene og rollback-planene bor i Jarvis-modulene og kan ikke flyttes til en leverandør). Ingen ny leverandør eller connector er innført og ingen er gjort til kjerne (`CORE_DEPENDENCY_DECISION_REQUIRED=false`).

**Telleavvik (rapportert, ikke «rettet»):** ordren oppgir 67 utsatte handlinger; `origin/main` (`88791905`) hadde **66** (`sibling_of_covered` 17, `internal_registration` 16, `no_readback_action` 13, `async_effect` 9, `finance_owner_gated` 7, `effect_not_observable` 3, `no_live_write_transport` 1). Totalen på main var 111 (8 `covered`, 16 `existing_chain`, 21 `owner_override`, 66 `deferred`). Ordren nevner også `apps/api/src/class-c-adapters.ts`; den filen finnes ikke: adapterne registreres i `apps/api/src/class-c-wiring.ts` og `modules/tool-gateway/src/class-c-adapters.ts` (hotspotene `gateway.ts`, `main.ts` og `worker-main.ts` er ikke rørt).

## 1. Sammendrag: før og etter

| Status | main (`88791905`) | etter AUTH2b |
|---|---|---|
| `covered` | 8 | **28** (17 fra `sibling_of_covered` + 3 nye i del 2) |
| `existing_chain` | 16 | 16 |
| `owner_override` | 21 | 21 |
| `internal_audited` (NY status) | - | **6** |
| `deferred` | 66 | **41** |
| Sum | 111 | **112** (`drive.untrash` er en NY handling) |

| Kategori for `deferred` | Før | Etter | Hva skjedde |
|---|---|---|---|
| `sibling_of_covered` | 17 | 0 | alle 17 er `covered` (§2) |
| `internal_registration` | 16 | 10 | 6 er `internal_audited` (AST-bevist), 10 står med målt årsak (§4) |
| `no_readback_action` | 13 | 12 | `github.comment_on_issue` er `covered` (§3); resten vurdert (§7, §10) |
| `async_effect` | 9 | 9 | vurdert, ingen bygget: krever async-semantikk i pipelinens kjerne (§10) |
| `finance_owner_gated` | 7 | 7 | IKKE bygget, ingen leverandørkontakt: `HARD_EXTERNAL_BLOCKER` (§6) |
| `effect_not_observable` | 3 | 2 | `vercel.upsert_env` er `covered`; promote og rollback gjenstår (§10) |
| `no_live_write_transport` | 1 | 1 | `calendar.create_event`: ingen skrivesti i live-transporten (§10) |

**Bygget:** (1) 17 domene-/familieadaptere (§2); (2) tre D-41-adaptere med to nye utvidelsesverktøy, registrert flaggstyrt (§3); (3) statusen `internal_audited` med en AST-vakt (§4); (4) A-I2-beslutningen pinnet av test (§5); (5) kapabilitetsaudit mot offisiell dokumentasjon, sporbar per leverandør (§7); (6) oppdaterte, konkrete begrunnelser for alle 41 gjenværende utsatte handlinger i dekningstabellen. **IKKE bygget:** finans (§6), async-handlinger, Vercel promote/rollback, kalenderskriving, meldingsvarsler, n8n, Make, Cloudflare, forretningsoppfølginger og de ti `internal_registration`-handlingene uten bevist revisjon (alle `DEFERRED` med årsak og Q-forslag, §10).

Dekningsvakten (`wpauth2a-class-c-coverage.test.ts`, K6), tilleggsvaktene (`wpauth2a-fix1-guards.test.ts`) og drift-testen (`wpauth2a-class-c-runbook.test.ts`) er utvidet: en ny klasse C-handling uten stilling, en `covered` uten adapter, en adapter uten gyldige lesehandlinger, en `internal_audited` uten bevis og en endring i tabellen i §8 uten at runbooken regenereres feller testene.

## 2. Del 1: de 17 `sibling_of_covered`-handlingene er nå `covered`

Alle følger AUTH2a-formen: ren `validate` (uten I/O), preflight-lesing med klasse A-handlinger som FINNES fra før (ingen ny handling, ingen `preflight_action` på eksisterende definisjoner), forventet diff per felt, rollback-plan som data. Fritekst (titler, beskrivelser, lukkegrunner, meldingstekst, kontaktfelt) leses aldri inn i bevis; kun enum-verdier, flagg og avtrykk `{sha256_12, length}`.

| Handling | Lesing før og etter | Forventet diff | Rollback-plan | Kan ikke observeres |
|---|---|---|---|---|
| `business.close_lead` | `business.inspect_lead` | `status` = utfallet, `closed` = sann, `has_close_reason` = sann når grunn er oppgitt (uten grunn nullstilles den kun når utfallet endres) | `business.update_lead_status` tilbake til forrige status; `none` hvis raden allerede var lukket med samme utfall | lukkegrunnens tekst (kun flagg; teksten ligger i `business_change_log`) |
| `business.close_opportunity` | `business.inspect_opportunity` | `stage` = utfallet, `closed`, lukkegrunn som over, `value_ore` = oppgitt endelig verdi eller uendret | `business.update_opportunity_stage` tilbake (og forrige verdi når den var satt og endret) | lukkegrunnens tekst |
| `business.delete_lead` | `inspect_lead` før (må finnes) og etter | «borte» uttrykkes UTEN grensesnittendring: `inspect_lead` gir `{ok: true, data: null}`, roten `lead` settes til `null` og forventningen er `absent`; i tillegg tjenestens egen bekreftelse (`deleted: true` for riktig id) | **manuell**: slettingen er permanent; full før-tilstand ligger i `business_change_log.before_state` (`change_id` står i notatet) | - |
| `business.delete_opportunity` | `inspect_opportunity` | som `business.delete_lead` | manuell (som over) | - |
| `business.update_opportunity_stage` | `inspect_opportunity` (allerede handlingens `preflight_action`) | `stage` = ønsket, `closed` følger terminalregelen, lukkegrunn nullstilles når en lukket mulighet gjenåpnes, `value_ore` = oppgitt eller uendret | `update_opportunity_stage` tilbake til forrige stadium (og verdi); `none` når alt var som ønsket | - |
| `business.resolve_open_loop` | `business.read_open_loop` | `status` = `resolved`, løsningsgrunn finnes (kun flagg), utfall som oppgitt, fristen uendret; en løkke som ikke er `open` blokkeres (`open_loop_not_open`; tjenesten ville ellers svart «ingenting» uten å kaste) | **manuell** (ikke reverserbar; deteksjonen gjenåpner løkken selv hvis vilkåret fortsatt er sant) | finansavledet løkke (WP-N1b: `finance_withheld` uten felt): `unobservable`, verdikt `unverified`, aldri en stille suksess |
| `business.defer_open_loop` | `business.read_open_loop` | `due_at` = oppgitt øyeblikk (UTC-sammenligning når verdien har tidssone), status uendret, kun åpne løkker | samme handling med forrige frist | som over (finansavledet løkke) |
| `growth.set_experiment_status` | `growth.get_experiment` (første-bølgens transport) + den ekte tilstandsmaskinen `EXPERIMENT_TRANSITIONS` | `status` = ønsket; ulovlig overgang blokkeres FØR skriving (`invalid_transition:<fra>_to_<til>`); oppgitt resultatoppsummering gir flagget `has_result_summary` | samme handling tilbake når tilstandsmaskinen tillater det (ellers manuell prosedyre: f.eks. `running` til `draft` er ulovlig) | teksten i resultatoppsummeringen |
| `growth.conclude_experiment` | `growth.get_experiment_report` i samme verktøy (eksperimentregister v2; identitet fra den autentiserte konteksten, ikke fra parametere) | utfallsraden (id fra mutasjonen) finnes med forventet dom; status følger dommen (vinner/ingen vinner = `concluded`, avbrutt = `abandoned`, `inconclusive` lar status stå); eier-valgt vinner må være en variant i eksperimentet; `concluded`/`abandoned` blokkeres | **manuell**: utfallsraden er append-only; avsluttede eksperimenter kan bare gå til `draft` via `growth.set_experiment_status` | begrunnelse og rapportens fritekst |
| `operations.set_status` | `operations.get_task` + domenets tilstandsmaskin (felles fabrikk `statusMachineAdapter`) | `status` = ønsket, `closed` følger `done`/`cancelled`; uendret status er no-op | tilbake til forrige status når overgangen tilbake er lovlig, ellers manuell | tittel og beskrivelse |
| `operations.escalate_task` | `operations.get_task` | `escalation_level` økt med nøyaktig én, `escalated_at` satt, uttrykkelig mottaker som oppgitt (uten mottaker faller tjenesten tilbake til leverandørens kontakt: tolerert) | **manuell** (eskalering er ikke reverserbar; hendelsen står i `operations_task_events`) | mottaker uten uttrykkelig oppgitt |
| `product.set_status` | `product.get_item` + domenets tilstandsmaskin | `status` = ønsket, `closed` følger `shipped`/`declined`/`closed` | tilbake når lovlig, ellers manuell | tittel og beskrivelse |
| `contract.set_status` | `contract.get_contract` + kontraktens tilstandsmaskin (ingen LLM avgjør om en juridisk overgang er gyldig) | `status` = ønsket; ingen lukketidsstempel-kolonne | tilbake når lovlig, ellers manuell | tittel og motpart |
| `comms.contacts_create` | `contacts_get` på ressursnavnet transporten returnerer | kontakten finnes, ressursnavnet stemmer og hvert oppgitt felt har det oppgitte avtrykket (navn: kun at et visningsnavn finnes, Google beregner visningsformen); ikke funnet rett etter skriving er `unverified`, aldri `mismatch` | `comms.contacts_delete` på ressursnavnet | selve personopplysningene (kun avtrykk) |
| `comms.contacts_update` | `contacts_get` før og etter; etag-sjekk i preflight (`etag_conflict`) | oppgitte felt har oppgitt avtrykk, øvrige felt er uendret | **manuell** (forrige verdier lagres ikke: personvern) | selve personopplysningene |
| `comms.edit_message` | `check_message_target` (allerede `preflight_action`) før og etter | meldingen finnes og leverandøren bekreftet redigeringen av NØYAKTIG denne meldingen (`external_id` = mål-id); kun `slack`/`discord` kan redigeres (`channel_not_editable`) | **manuell** | meldingsteksten (`unobservable: message_text`, `coverage.complete: false`) |
| `drive.create_folder` | forelder via `get_metadata` (kun når oppgitt), readback `get_metadata` på returnert id | som `drive.create_file` (id, navn som avtrykk, ikke i papirkurven, kun i oppgitt forelder) pluss at typen er en mappe (`application/vnd.google-apps.folder`) | `drive.trash` på mappen (innholdet følger med) | - |

**Sletting uten grensesnittendring.** Pipelinens `after.snapshot` kalles bare når alle påkrevde lesinger lyktes; en FEILET lesing gir `unverified` (`postcondition_unverified:readback_failed`) før adapteren ser noe. `{ok: true, data: null}` leses av adapteren som «raden finnes ikke». Et svar som verken er `null` eller et objekt kastes (`class_c_business_<art>_unreadable`) og blir aldri lest som «borte»; en slettemutasjon som bare er bekreftet av tjenesten, men der raden fortsatt finnes, gir `mismatch` (testet: «ack-only»-varianten). De åtte AUTH2a-adapterne er uendret (differensialtesten).

**Identitet og isolasjon.** De interne domenehandlingene (forretning, vekst, drift, produkt og avtaler) bruker det interne credential-navnet `JARVIS_BUSINESS_INTERNAL_TOKEN` (en intern sentinel, ingen leverandørhemmelighet) og tar `tenant_id` (og valgfri `memory_space`) som parametere; comms-handlingene bruker eierbindingen (`JARVIS_COMMS_OWNER_BINDING`) og Drive-handlingene `JARVIS_GOOGLE_TOKEN`. Adapterne viderefører nøyaktig de samme identitetsfeltene til lesingen som til mutasjonen. Bevist med en annen tenant i flytestene: raden til en annen tenant er «ikke funnet» og blokkerer (RLS), uten at noe skrives.

## 3. Del 2: D-41-kapabilitet (tre nye `covered`: `vercel.upsert_env`, `github.comment_on_issue`, `drive.untrash`)

| Handling | Lesing før og etter | Forventet diff | Rollback-plan | Kan ikke observeres |
|---|---|---|---|---|
| `vercel.upsert_env` | `vercel.list_env` (klasse A, finnes fra før) før og etter | nøkkelen finnes og dekker de ønskede målene (union av alle poster for nøkkelen); antall og avtrykk av ALLE andre nøkler er uendret (navn lagres ikke i bevis) | manuell (forrige verdi kan ikke leses; ingen slett-handling: `DEFERRED`) | **verdien** (`unobservable: value`, `coverage.complete=false`) |
| `github.comment_on_issue` | ingen før-lesing (ingen lesehandling for ett issue); etter: NY `github.get_issue_comment` (klasse A) på returnert id | kommentaren finnes, har returnert id og tilhører riktig issue/PR; `body_matches_request` er kun bevis (avtrykk), aldri tekst | manuell med id og lenke (slett-handling: `DEFERRED`; sletting er destruktiv) | **teksten** (kun avtrykk) |
| `drive.untrash` | NY handling (utvidelsesverktøy): `drive.get_metadata` før og etter | `trashed` er usann; navn og foreldre uendret; ikke-slettet mål er en idempotent no-op (`not_trashed`) | `drive.trash` (ferdig kall) | - |

**Utvidelsesverktøy og registrering.** Adapterne trenger to handlinger som ikke fantes: `github.get_issue_comment` (klasse A, `GET /repos/{eier}/{repo}/issues/comments/{id}`; returnerer kun id, issue-nummer, lenke og avtrykk av teksten, aldri teksten) og `drive.untrash` (klasse C, `trashed=false`; speilbildet av `drive.trash`, samme credential, scope og `preflight_action`). De står i `modules/tool-gateway/src/class-c-extension-tools.ts` (`classCExtensionTools`, nøklene i `CLASS_C_EXTENSION_TOOL_KEYS`) og legges til på SLUTTEN av `firstWaveTools()` (`integrations.ts:4393`, før `additionalTools`) KUN når `classCExtensionsEnabled()` er sann, dvs. når `JARVIS_CLASS_C_PIPELINE` er `observe` eller `enforce` (ukjent verdi = `off`, samme tolkning som `createClassCWiring`). Hvorfor ikke alltid: et nytt verktøy i registeret med flagget AV ville endret kandidatflaten som `wph1-flag-off-selection-baseline` og `wph2-flag-off-main-parity` pinner mot en ren main, og en ny `preflight_action` på en eksisterende definisjon ville endret gatewayens `needsEvidence` (`gateway.ts:1248`; filen er ikke rørt). Ingen krok i `main.ts` eller `worker-main.ts`: api og worker kaller begge `firstWaveTools()` og `createClassCWiring` (`class-c-wiring.ts:53`) og leser samme miljøvariabel, så adaptere og verktøy følger hverandre (parity-test). Verktøyene står IKKE i `CHAT_ACT_TIER`/`CHAT_READ_TIER` (fail-lukket; en egen eierbeslutning kreves, `PARTIAL`, se §10).

**Feil-, idempotens- og rollbackstier (testet mot de ekte transportene med fake-leverandør, `modules/tool-gateway/test/wpauth2b-class-c-adapters.test.ts`):** leverandørfeil på mutasjonen (`tool_failed`, ledger `failed`, ingen etter-lesing), «ikke funnet» rett etter skriving (ett avgrenset readback-forsøk), delvis effekt (Vercel: nøkkelen finnes, men ett av målene mangler; GitHub: kommentaren hører til et annet issue), ack uten effekt (`postcondition_mismatch`), 403 på readback etter skriving (`unverified`, skrivingen er utført og beviset sier det), replay med samme idempotensnøkkel (`deduplicated`, ingen ny leverandørkall) og rollback-planene som ferdige kall. `github.comment_on_issue` er IKKE idempotent hos GitHub (hvert kall lager en kommentar): det er Jarvis' idempotensnøkkel i ledgeren som hindrer dobbel utførelse.

Rollback for `drive.trash` er dermed et ferdig kall mot `drive.untrash` (var manuell i AUTH2a).

## 4. Del 3: `internal_registration` og den nye statusen `internal_audited`

**Valget (D-64):** disse handlingene endrer kun Jarvis' EGEN tilstand (`JARVIS_CANONICAL`): det finnes ikke noe eksternt system å lese tilbake fra. En adapter som leser Jarvis' egen tabell på nytt etter at tjenesten har skrevet den tilfører bare ventetid. Det ærlige beviset er et annet: tjenesten skriver revisjonsraden (`writeAudit`) i SAMME transaksjon som endringen, så det aldri finnes en endring uten revisjon eller en revisjon uten endring, og revisjonsraden ER readback. Statusen `internal_audited` sier akkurat det, og den er vaktet: en handling kan ikke stå som `internal_audited` uten et maskinlesbart bevis (`audit_proof`: fil, klasse/fabrikk og metode i `ClassCAuditProof`, `class-c-coverage.ts:158`), og `assessClassCCoverage` feller en `internal_audited` uten bevis, et bevis på en annen status og en `internal_audited` med registrert adapter (`class-c-coverage.ts:197-198`).

**Vakten** (`apps/api/test/wpauth2b-internal-audit-guard.test.ts`, hjelper `apps/api/test/support/audit-proof-ast.ts`, TypeScript-AST over den FAKTISKE kildefilen): metoden kaller en transaksjonshjelper (`withMemoryTransaction` fra `@jarvis/memory` eller `withTenantTransaction` fra `@jarvis/core`) med en funksjon som siste argument; innenfor funksjonen finnes et AWAITED kall til `writeAudit(klient, ...)` (importert fra `@jarvis/core`), enten direkte eller via en hjelper i samme klasse som selv awaiter `writeAudit` på sin første parameter, og første argument er TRANSAKSJONSKLIENTEN. Vakten feller: revisjon etter transaksjonen, revisjon mot en annen tilkobling (`this.pool`), revisjon uten `await`, en hjelper som ikke bruker klienten, et annet funksjonsnavn enn `writeAudit`, `writeAudit` fra feil modul, manglende transaksjonshjelper, ukjent klasse og ukjent metode (selvtest A). I tillegg beviser testen at handlingen faktisk går til metoden beviset gjelder (transportens `case` kaller metoden).

| Handling | Bevis (fil, klasse eller fabrikk, metode) |
|---|---|
| `situations.subscribe` | `modules/situations/src/subscriptions.ts`, `SubscriptionRegistry.subscribe` (via `audit`-hjelperen) |
| `situations.set_subscription_enabled` | `modules/situations/src/subscriptions.ts`, `SubscriptionRegistry.setEnabled` |
| `situations.remove_subscription` | `modules/situations/src/subscriptions.ts`, `SubscriptionRegistry.remove` |
| `situations.set_critical_quiet_bypass` | `modules/situations/src/service.ts`, `SituationEngine.setCriticalQuietBypass` (WP-G4 B-MEDIUM-5) |
| `situations.reset_rule_tuning` | `modules/situations/src/tuning.ts`, `FeedbackService.resetTuning` (revisjon kun når en rad ble fjernet) |
| `executive.record_evolution_decision` | `apps/api/src/evolution-decisions.ts`, `createEvolutionDecisionRecorder.record` (revisjonsraden ER effekten) |

**De ti som IKKE kan bevises** (målt, og selv vaktet: test C feller dem hvis tjenesten begynner å skrive revisjon, og krever da at handlingen flyttes til `internal_audited`; `comms/src/store.ts`, `meetings.ts`, `contacts.ts`, `owner-actions.ts` og `conversation-graph/src/service.ts` kaller aldri `writeAudit`):

| Handling | Målt årsak | Adapter mulig? |
|---|---|---|
| `comms.authorize_account` | `CommsStore.authorizeAccount` skriver kontoraden i én transaksjon, men ingen revisjonsrad | ja, via `list_accounts` (ikke bygget) |
| `comms.decide_contact_conflict` | `decideContactConflict` skriver avgjørelsen uten revisjonsrad | ja, via `list_contact_conflicts` |
| `comms.meeting_confirm_participant` | `MeetingService.confirmParticipant` uten revisjonsrad | ja, via `meeting_get` |
| `comms.meeting_decide_commitment` | `MeetingService.decide` uten revisjonsrad | ja, via `meeting_commitments` |
| `comms.meeting_ingest_text` | `MeetingService.ingestText` uten revisjonsrad; readback er fritekstavledet | kun antall/avtrykk |
| `comms.contacts_unlink` | koblingen endres av identitetsgrafen (`revokeLinksBySource`/`restoreLinksBySource`) uten revisjonsrad; innstramming (§5) | nei (aldri blokkerbar) |
| `situations.set_autonomy_policy` | egen eier-vakt (WP-G4b), returnerer raden, men ingen revisjonsrad i samme transaksjon | ja, via `list_autonomy_policies` |
| `situations.set_notification_policy` | policyraden skrives uten revisjonsrad i samme transaksjon (i motsetning til `set_critical_quiet_bypass`) | ja, via `get_notification_policy` |
| `situations.clear_autonomy_policy` | `clearAutonomyPolicyScopes` fjerner bindinger uten revisjonsrad; innstramming (§5) | nei (aldri blokkerbar) |
| `situations.release_stuck_act_claim` | frigir reservasjonen uten revisjonsrad; ingen lesehandling for én reservasjon | nei (ingen lesing) |

**Grenser (ærlig):** beviset gjelder STRUKTUREN (samme klient, awaited, innenfor transaksjonen), ikke at hver kodevei skriver (f.eks. skriver `resetTuning` kun når en rad ble fjernet). Gatewayens egen audit-/ledger-rad for verktøykallet er ikke atomisk med domenetransaksjonen (uendret fra main). For de ti er to veier åpne (Q-forslag K i §10): legge til revisjon i samme transaksjon i tjenesten (egen pakke; endrer atferd også med flagget AV, derfor ikke gjort her), eller bygge adaptere via de eksisterende lesingene.

## 5. A-I2: kontrolleffekt-handlinger utenfor eierlisten får INGEN adapter

AUTH2a §4 krevde at AUTH2b tok stilling til hver kontrolleffekt-handling utenfor `CLASS_C_OWNER_OVERRIDE_ACTIONS`: legge den til i listen (en endring av pipelinens kjerne, utenfor scope) eller gi den en vanlig adapter (som kan BLOKKERE handlingen i `enforce`, og dermed gjøre en innstramming eller et stopp betinget av en lesing). AUTH2b valgte et tredje alternativ: **ingen adapter, pinnet av test.** En handling uten adapter berøres aldri av pipelinen (`begin()` gir ingen kjøring), så den kan aldri blokkeres, med samme kjøretidseffekt som eier-overstyringen, uten å røre kjernen. Prisen er ærlig: handlingene har ingen preflight/readback fra pipelinen (de står som `deferred`, `internal_audited` eller `existing_chain`). Test D i `wpauth2b-internal-audit-guard.test.ts` pinner de 15 (status og kategori per handling) og feller en adapter for dem.

| Handling | Stilling | Begrunnelse |
|---|---|---|
| `finance_neonomics.revoke_consent` | `deferred` / `finance_owner_gated` | tilbakekall = innstramming: aldri blokkerbar; finans er `HARD_EXTERNAL_BLOCKER` (§6) |
| `finance_wallester.unfreeze_card` | `deferred` / `finance_owner_gated` | opphev frys er en LØSNING, ikke eierens stopp: ingen adapter nå fordi finans ikke bygges. Hvis finans bygges senere er dette den ene i listen som BØR få en vanlig blokkerende adapter (eierens frys skal ikke oppheves på feil mål) |
| `executive.record_evolution_decision` | `internal_audited` | registrerer kun eierens avgjørelse; revisjonsraden ER effekten; step-up håndheves |
| `situations.reset_rule_tuning` | `internal_audited` | en blokkerende adapter ville gjort tilbakestillingen betinget |
| `situations.clear_autonomy_policy` | `deferred` / `internal_registration` | tilbakekall av autonomibindinger: innstramming |
| `comms.contacts_unlink` | `deferred` / `internal_registration` | fjerner en kobling: innstramming |
| `growth_googleads.pause_ad`, `pause_ad_group`, `pause_campaign`, `pause_keyword`; `growth_linkedin.pause_campaign`; `growth_metaads.pause_ad`, `pause_ad_set`, `pause_campaign`; `growth_tiktok.pause_campaign` (ni) | `existing_chain` | WP-D3-kjeden (egen preflight, validator, etterbetingelse og step-up); pause er en innstramming |

Q-forslag N (§10): gjør «aldri blokkerbar» til en eksplisitt regel ved å legge de fem innstrammingene (`revoke_consent`, `clear_autonomy_policy`, `contacts_unlink`, `reset_rule_tuning`, `record_evolution_decision`) i `CLASS_C_OWNER_OVERRIDE_ACTIONS` i en egen pakke som får røre kjernen.

## 6. Del 4: finans (`finance_owner_gated`, 7 handlinger): IKKE bygget

Pengehandlinger bak eier-/step-up-port. Det er verken bygget kode, kontaktet noen leverandør eller åpnet noen test-/sandkasse-konto: `finance_neonomics.revoke_consent`, `finance_vipps.cancel_payment`, `finance_wallester.activate_card`, `close_card` (`reversible: false`), `submit_card` (betaling, `reversible: false`), `unfreeze_card` og `update_spend_policy`. Eksisterende lesehandlinger i finansmodulen (`get_consent`, `get_capture` og `refresh_payment_state`, `get_card`, `get_spend_policy`) er de naturlige readback-kandidatene, men leverandørens tilstandsnavn og semantikk (hva en avbrutt betaling, et aktivert eller lukket kort og et tilbakekalt samtykke viser) er **`NOT VERIFIED`**: ingen offisiell dokumentasjon er lest for disse leverandørene i AUTH2b. `HARD_EXTERNAL_BLOCKER` (rapporteres til eieren, bygges ikke): (1) sandkasse-/testmodus-credentials for hver leverandør (må ikke finnes i repoet; `request_credential`), (2) eierens beslutning om når pengehandlingene bygges, (3) verifisert leverandørsemantikk mot offisiell dokumentasjon, (4) en testkonto der ingen ekte penger flyttes. Begrunnelsene i `class-c-coverage.ts:78-84` er oppdatert tilsvarende (A-I2 for `revoke_consent` og `unfreeze_card`, §5).

## 7. Kapabilitetsaudit (D-41) per leverandør

Metode og begrensning: kilder er lest som **WebSearch-sammendrag av de offisielle sidene 2026-12-16** (se Kilder under); en direkte sidelesing var ikke mulig (WebFetch ga ENOTFOUND for `developers.google.com`, `docs.github.com` og `vercel.com`; øvrige sider ble ikke forsøkt hentet direkte). Alt står derfor som **`NOT VERIFIED` mot ekte kontoer**, og scope-navn må kontrolleres mot eierens faktiske tokens før `enforce`. Det som ikke er funnet i kildene står som `NOT VERIFIED` og er aldri gjettet. Kolonnen «API» bruker L (les), S (skriv), D (slett), T (tilgangsstyring). **Eier og delegert** (felles for alle rader): pipelinen endrer aldri HVEM som får utføre en handling (policy, step-up og eierstopp er uendret, AUTH2a §4); sovereign owner kjører klasse C uten ekstra godkjenning (D-41), delegerte jobber følger vanlig policy og kapabilitetsklasse, og chatten får utvidelsesverktøyene ikke (§3). **Idempotens** er to lag: leverandørens egen, og Jarvis' idempotensnøkkel i ledgeren (replay gir `deduplicated` eller den lagrede `unverified`-årsaken, aldri et nytt leverandørkall). **Sandbox** gjelder akseptanseløp (skaderadius); produksjonens tilgangsnivå er uendret (D-41).

**Kilder (alle lest som WebSearch-sammendrag 2026-12-16):**
S1 `https://docs.github.com/en/rest/issues/comments` · S2 `https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens` · S3 `https://docs.github.com/en/rest/pulls/pulls` · S4 `https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api` · S5 `https://github.blog/changelog/2026-02-19-workflow-dispatch-api-now-returns-run-ids/` og `https://docs.github.com/en/rest/actions/workflows` · S6 `https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update` · S7 `https://developers.google.com/workspace/drive/api/reference/rest/v3/files` · S8 `https://developers.google.com/workspace/drive/api/guides/enable-shareddrives` · S9 `https://developers.google.com/workspace/drive/api/guides/delete` · S10 `https://docs.vercel.com/docs/rest-api/reference/endpoints/projects/create-one-or-more-environment-variables` · S11 `https://community.vercel.com/t/post-v10-projects-idorname-env-upsert-true-creates-duplicate-keys-for-overlapping-targets/50914` (fellesskapsinnlegg, ikke offisiell dokumentasjon) · S12 `https://vercel.com/docs/rest-api/projects/point-production-traffic-to-a-given-deployment` og `https://vercel.com/docs/deployments/promote-preview-to-production` · S13 `https://developers.google.com/workspace/calendar/api/v3/reference/events/insert` · S14 `https://developers.google.com/people/api/rest/v1/people/createContact` og `https://developers.google.com/people/contacts-api-migration` · S15 `https://docs.n8n.io/connect/n8n-api/workflow` · S16 `https://docs.slack.dev/reference/methods/chat.update/`, `https://docs.slack.dev/reference/methods/chat.postMessage/` og `https://docs.slack.dev/reference/methods/conversations.history/` · S17 `https://www.twilio.com/docs/messaging/api/message-resource` · S18 `https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages/` og `https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status` · S19 `https://docs.discord.com/developers/resources/message` · S20 `https://developers.cloudflare.com/api/resources/cache/methods/purge/` · S21 `https://developers.make.com/api-documentation/api-reference/scenarios`.

### 7.1 GitHub (credential `JARVIS_GITHUB_TOKEN`)

| Handling | API | Scope eller tillatelse (kilde) | Klasse | Idempotens | Sandbox | Status |
|---|---|---|---|---|---|---|
| `github.comment_on_issue` | S `POST /repos/{owner}/{repo}/issues/{issue_number}/comments` | fine-grained: «Issues» write ELLER «Pull requests» write (S1, S2); klassisk token: NOT VERIFIED | C | ikke idempotent hos GitHub (ny kommentar per kall); ledger-nøkkel hindrer dobbel utførelse | testrepo med testissue | `covered` (teksten uobserverbar) |
| `github.get_issue_comment` (NY) | L `GET /repos/{owner}/{repo}/issues/comments/{comment_id}` | «Issues» read ELLER «Pull requests» read (S1, S2) | A | naturlig idempotent | som over | bygget; `PARTIAL`: ikke i chattens trinn |
| slett kommentar | D `DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}` | «Issues» write ELLER «Pull requests» write (S1, S2) | ville vært D (ødeleggende) | 404 andre gang | testrepo | `DEFERRED`: ingen handling i registeret; rollback for `comment_on_issue` er manuell (id og lenke i beviset) |
| `github.list_pull_requests` (eksisterende; brukes av `create_pr`-adapteren) | L | «Pull requests» read | A | idempotent | - | `PARTIAL`: `per_page=50` uten `head`/`base`-filter og uten `Link`-paginering; dokumentert: `state`, `head=eier:gren`, `base`, `per_page` høyst 100 og `Link`-header (S3, S4), så `open_pr_exists` ser kun side 1 (kun advarsel) |
| `github.dispatch_workflow` | S `POST .../actions/workflows/{id}/dispatches` | NOT VERIFIED (ikke søkt) | C | ikke idempotent | testrepo | `DEFERRED`: uten `return_run_details` gir kallet 204 uten kjøre-ID; med den gir det `workflow_run_id` (S5) |
| `github.rerun_workflow_run`, `github.cancel_workflow_run` | S | NOT VERIFIED | C | asynkron | testrepo | `DEFERRED` (async) |
| tilgangsstyring (samarbeidere, grenbeskyttelse) | T | - | - | - | - | ikke vurdert i AUTH2b (ingen handling i registeret) |

### 7.2 Google Drive (credential `JARVIS_GOOGLE_TOKEN`; Jarvis-scope `drive.write`, det ekte OAuth-scopet bestemmes av eierens samtykke)

| Handling | API | Scope eller tillatelse (kilde) | Klasse | Idempotens | Sandbox | Status |
|---|---|---|---|---|---|---|
| `drive.create_folder` | S `files.create` med mappe-MIME-type | NOT VERIFIED (kun `files.update` er søkt) | C | ikke idempotent; ledger-nøkkel; readback på returnert id | testmappe | `covered` |
| `drive.untrash` (NY) | S `files.update` med `trashed=false` | `drive`, `drive.file`, `drive.metadata`, `drive.appdata` eller `drive.scripts` (S6); hvilket som er MINSTE scope for ren trash/untrash står ikke i referansen: NOT VERIFIED; `capabilities.canTrash` og `canUntrash` finnes på filen (S7) | C | idempotent (samme verdi; allerede utenfor papirkurven er `not_trashed`) | testmappe | `covered`; `PARTIAL` for `supportsAllDrives` (under) |
| `drive.trash`, `drive.move`, `drive.rename`, `drive.update_content`, `drive.create_file` (AUTH2a) | S | som over (ikke på nytt verifisert) | C | som AUTH2a | testmappe | `covered` (AUTH2a); rollback for `drive.trash` er nå et ferdig kall |
| permanent sletting og tømming av papirkurv | D | NOT VERIFIED | ville vært D | - | - | `DEFERRED`: ingen handling i registeret |
| tilgangsstyring (`permissions.*`, deling) | T | NOT VERIFIED | - | - | - | ikke vurdert i AUTH2b |
| `supportsAllDrives` | - | den offisielle guiden sier at apper skal sende `supportsAllDrives=true` for delte stasjoner (S8, S9), mens referansen for `files.get` og `files.update` kaller parameteren utfaset (alle apper antas å støtte delte stasjoner): motstrid mellom offisielle sider | - | - | delt stasjon (finnes ikke i test) | `PARTIAL`, `NOT VERIFIED`: transporten sender den ikke; filer i delte stasjoner kan gi 404 (uendret fra main) |

### 7.3 Vercel (credential per transport; team-id valgfri)

| Handling | API | Scope eller tillatelse (kilde) | Klasse | Idempotens | Sandbox | Status |
|---|---|---|---|---|---|---|
| `vercel.upsert_env` | S `POST /v10/projects/{idOrName}/env?upsert=true`, kropp `key`, `value`, `type`, `target` | Vercel-token (konto/team); presise rettigheter NOT VERIFIED (S10) | C | idempotent hos leverandøren (`upsert=true`: eksisterende verdi oppdateres); fellesskapsinnlegg melder duplikatposter ved overlappende mål (S11, uoffisielt): adapteren summerer målene over ALLE poster for nøkkelen og lagrer antallet (`entries_for_key`) | testprosjekt, mål `development` | `covered` (verdien uobserverbar, `coverage.complete=false`) |
| `vercel.list_env` (eksisterende) | L `GET /v9/projects/{id}/env` | som over | A | idempotent | - | transporten returnerer kun `id`, `key`, `type`, `target`, `updated_at`; verdier droppes (også `plain`) |
| env-type `sensitive` (write-only) | S | S10 | - | - | - | `PARTIAL`: transporten sender kun `encrypted` eller `plain` |
| slett miljøvariabel | D | NOT VERIFIED | ville vært D | - | - | `DEFERRED`: ingen handling i registeret |
| `vercel.promote_deployment` | S `POST /v10/projects/{projectId}/promote/{deploymentId}` (tomt svar) | NOT VERIFIED (S12) | C | NOT VERIFIED; asynkron: dokumentasjonen sporer den via `readySubstate` (`PROMOTED`) og anbefaler webhooken `deployment.promoted` | testprosjekt | `DEFERRED` (`read_deployment` normaliserer ikke `readySubstate`) |
| `vercel.rollback_deployment` | S `POST /v1/projects/{id}/rollback/{deployment}` (transportens endepunkt; dokumentasjon NOT VERIFIED) | NOT VERIFIED | C | NOT VERIFIED | testprosjekt | `DEFERRED` |
| tilgangsstyring (team, tokens) | T | - | - | - | - | ikke vurdert i AUTH2b |

### 7.4 comms: Google Contacts, meldinger og varsler

| Handling | API | Scope eller tillatelse (kilde) | Klasse | Idempotens | Sandbox | Status |
|---|---|---|---|---|---|---|
| `comms.contacts_create` | S `people.createContact` | `https://www.googleapis.com/auth/contacts` (S14) | C | ikke idempotent; ledger-nøkkel; readback `contacts_get` på ressursnavn | testkontakt (syntetiske felt) | `covered` |
| `comms.contacts_update` | S `people.updateContact` | `contacts` (S14) | C | etag-sjekk i preflight (`etag_conflict`) | testkontakt | `covered` |
| kontakt-sletting (`comms.contacts_delete`, eksisterende; rollback for create) | D `people.deleteContact` | `contacts` (S14) | - | - | testkontakt | eksisterende handling |
| `comms.edit_message` | S Slack `chat.update` | `chat:write` (S16); Discord NOT VERIFIED | C | leverandørens bekreftelse av NØYAKTIG denne meldingen | testkanal | `covered` (teksten uobserverbar) |
| `comms.contacts_sync` | S | `contacts` | C | samlet, ingen enkeltpost å lese | - | `DEFERRED` |
| `slack.notify`, `discord.notify`, `twilio.notify`, `telnyx.notify`, `whatsapp.notify` | S; lesing: Slack `conversations.history` med `latest` + `inclusive=true` + `limit=1` (krever `channels:history`, `groups:history`, `im:history` eller `mpim:history`, S16); Twilio hente-melding på SID (statusen går asynkront: `queued`, `sent`, `delivered`; statusvarsler er den dokumenterte sporingsmåten, S17); WhatsApp: status via webhooks (S18), hente-melding NOT VERIFIED; Discord: hent-kanalmelding krever VIEW_CHANNEL og READ_MESSAGE_HISTORY (S19); Telnyx: NOT VERIFIED | `chat:write` (Slack, S16); øvrige NOT VERIFIED | C | ikke idempotent; ledger-nøkkel | testkanal/testnummer | `DEFERRED` (Slack: nytt eier-samtykke til historikk-scopes) |

### 7.5 Kalender, n8n, Make og Cloudflare

| Handling | API | Scope eller tillatelse (kilde) | Klasse | Idempotens | Sandbox | Status |
|---|---|---|---|---|---|---|
| `calendar.create_event` | S `events.insert` | `calendar`, `calendar.events`, `calendar.app.created` eller `calendar.events.owned` (S13) | C | krever klientvalgt hendelses-id | testkalender | `DEFERRED`: live-transporten har ingen skrivesti; ny skrivescope betyr nytt eier-samtykke |
| `n8n.activate_workflow`, `n8n.deactivate_workflow` | S `/workflows/{id}/activate` er utfaset til fordel for `/publish`; `active` utfaset til `activeVersionId` | `workflow:activate`, lesing `workflow:read` (S15) | C | idempotent (samme tilstand) | testinstans | `DEFERRED`: API-et er i overgang, ingen normalisert `get_workflow` |
| `make.run_scenario` | S `POST /scenarios/{id}/run`; `responsive: false` gir `executionId`; status via `GET /scenarios/{id}/executions/{executionId}` eller logs-endepunktet | token-scope NOT VERIFIED (S21) | C | ikke idempotent | testscenario | `DEFERRED` (async; transport og lesing mangler) |
| `cloudflare.purge_cache` | S `POST /zones/{zone_id}/purge_cache` | NOT VERIFIED (S20) | C (`reversible: false`) | idempotent i effekt | testsone | `DEFERRED`: ingen status- eller lese-endepunkt funnet |
| `google_veo`, `higgsfield`, `kling`, `runway`, `openai_images` (generering) | S | NOT VERIFIED (ikke søkt) | C (betalt) | ikke idempotent | - | `DEFERRED` (betalt, asynkron, ingen statuslesing; pengeeffekt avgjøres av eieren) |

### 7.6 Domenemoduler og finans

Forretning, vekst, drift, produkt og avtaler er `JARVIS_CANONICAL` (D-64): Jarvis eier tilstanden, og full kapabilitet (les, skriv, slett) er tjenestenes egen; readback-kontraktene og tilstandsmaskinene er Jarvis' og beskrevet i §2. Det finnes ingen ekstern leverandør å revidere. Finans (Neonomics, Vipps, Wallester) er IKKE revidert: ingen dokumentasjon lest og ingen leverandørkontakt (`HARD_EXTERNAL_BLOCKER`, §6).

## 8. Alle tidligere utsatte handlinger: før, etter og bevis

Tabellen dekker ALLE 66 handlinger som sto `deferred` på main, pluss den nye `drive.untrash` (67 rader; ordren oppga 67, se telleavviket øverst). Bevis: `fil:linje` relativt til `modules/` (adapteren og manifestlinjen i `class-c-coverage.ts`; vaktet av drift-testen), og testfilene med forkortelsene: **U** `apps/api/test/wpauth2b-class-c-adapters-unit.test.ts` · **F** `apps/api/test/wpauth2b-class-c-flow.test.ts` (hele `ToolGateway.execute()` mot embedded Postgres) · **FG** `apps/api/test/wpauth2b-class-c-flow-growth.test.ts` · **T** `modules/tool-gateway/test/wpauth2b-class-c-adapters.test.ts` · **TA** `modules/tool-gateway/test/wpauth2a-class-c-adapters.test.ts` · **C** `modules/comms/test/wpauth2b-class-c-adapter.test.ts` · **GA** `modules/growth/test/wpauth2a-class-c-adapter.test.ts` · **AG** `apps/api/test/wpauth2b-internal-audit-guard.test.ts` · **K** `apps/api/test/wpauth2a-class-c-coverage.test.ts` (K6-vakten). Etter-kolonnen er manifestets status og kategori. En `deferred` har alltid en målt årsak i manifestet og i denne tabellen; `NOT VERIFIED` betyr ikke lest mot offisiell dokumentasjon.

| Handling | Kategori før | Etter | Bevis og årsak |
|---|---|---|---|
| `business.cancel_followup` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:38`; K; ingen lesing av én oppfølging (`get_followup` mangler) |
| `business.close_lead` | `sibling_of_covered` | `covered` | `business/src/class-c-adapter-pipeline.ts:173`, `tool-gateway/src/class-c-coverage.ts:39`; U, F, K |
| `business.close_opportunity` | `sibling_of_covered` | `covered` | `business/src/class-c-adapter-pipeline.ts:174`, `tool-gateway/src/class-c-coverage.ts:40`; U, F, K |
| `business.complete_followup` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:41`; K; som over; `UPDATE ... WHERE status='open'` gir stille `null` |
| `business.defer_open_loop` | `sibling_of_covered` | `covered` | `business/src/class-c-adapter-open-loops.ts:122`, `tool-gateway/src/class-c-coverage.ts:42`; U, F, K |
| `business.delete_lead` | `sibling_of_covered` | `covered` | `business/src/class-c-adapter-pipeline.ts:269`, `tool-gateway/src/class-c-coverage.ts:43`; U, F, K |
| `business.delete_opportunity` | `sibling_of_covered` | `covered` | `business/src/class-c-adapter-pipeline.ts:270`, `tool-gateway/src/class-c-coverage.ts:44`; U, F, K |
| `business.resolve_open_loop` | `sibling_of_covered` | `covered` | `business/src/class-c-adapter-open-loops.ts:96`, `tool-gateway/src/class-c-coverage.ts:45`; U, F, K |
| `business.update_opportunity_stage` | `sibling_of_covered` | `covered` | `business/src/class-c-adapter-pipeline.ts:181`, `tool-gateway/src/class-c-coverage.ts:47`; U, F, K |
| `calendar.create_event` | `no_live_write_transport` | `deferred` / `no_live_write_transport` | `tool-gateway/src/class-c-coverage.ts:48`; K; live-transporten har ingen skrivesti; skrivescope = nytt eier-samtykke |
| `cloudflare.purge_cache` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:49`; K; ingen lesing/status for en purge dokumentert |
| `comms.authorize_account` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:50`; K; ingen revisjon i samme transaksjon (målt); adapter via `list_accounts` mulig |
| `comms.contacts_create` | `sibling_of_covered` | `covered` | `comms/src/class-c-adapter.ts:55`, `tool-gateway/src/class-c-coverage.ts:51`; C, U, K |
| `comms.contacts_sync` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:52`; K; samlet synk, ingen enkeltpost å lese |
| `comms.contacts_unlink` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:53`; K; ingen revisjon; innstramming: A-I2, aldri blokkerbar |
| `comms.contacts_update` | `sibling_of_covered` | `covered` | `comms/src/class-c-adapter.ts:99`, `tool-gateway/src/class-c-coverage.ts:54`; C, U, K |
| `comms.decide_contact_conflict` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:55`; K; ingen revisjon; adapter via `list_contact_conflicts` mulig |
| `comms.edit_message` | `sibling_of_covered` | `covered` | `comms/src/class-c-adapter.ts:161`, `tool-gateway/src/class-c-coverage.ts:56`; C, U, K |
| `comms.meeting_confirm_participant` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:57`; K; ingen revisjon; adapter via `meeting_get` mulig |
| `comms.meeting_decide_commitment` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:58`; K; ingen revisjon; adapter via `meeting_commitments` mulig |
| `comms.meeting_ingest_text` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:59`; K; ingen revisjon; fritekstavledet readback |
| `contract.set_status` | `sibling_of_covered` | `covered` | `agreements/src/class-c-adapter.ts:13`, `tool-gateway/src/class-c-coverage.ts:61`; U, F, K |
| `discord.notify` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:62`; K; ingen lesing av levert melding; krever READ_MESSAGE_HISTORY |
| `drive.create_folder` | `sibling_of_covered` | `covered` | `tool-gateway/src/class-c-adapter-drive.ts:265`, `tool-gateway/src/class-c-coverage.ts:64`; T, TA, U, K |
| `executive.record_evolution_decision` | `internal_registration` | `internal_audited` | `tool-gateway/src/class-c-coverage.ts:71`; AG |
| `finance_neonomics.revoke_consent` | `finance_owner_gated` | `deferred` / `finance_owner_gated` | `tool-gateway/src/class-c-coverage.ts:78`; K; HARD_EXTERNAL_BLOCKER (pengedomene); NOT VERIFIED |
| `finance_vipps.cancel_payment` | `finance_owner_gated` | `deferred` / `finance_owner_gated` | `tool-gateway/src/class-c-coverage.ts:79`; K; HARD_EXTERNAL_BLOCKER (betaling); NOT VERIFIED |
| `finance_wallester.activate_card` | `finance_owner_gated` | `deferred` / `finance_owner_gated` | `tool-gateway/src/class-c-coverage.ts:80`; K; HARD_EXTERNAL_BLOCKER; NOT VERIFIED |
| `finance_wallester.close_card` | `finance_owner_gated` | `deferred` / `finance_owner_gated` | `tool-gateway/src/class-c-coverage.ts:81`; K; HARD_EXTERNAL_BLOCKER; irreversibel; NOT VERIFIED |
| `finance_wallester.submit_card` | `finance_owner_gated` | `deferred` / `finance_owner_gated` | `tool-gateway/src/class-c-coverage.ts:82`; K; HARD_EXTERNAL_BLOCKER (betaling); NOT VERIFIED |
| `finance_wallester.unfreeze_card` | `finance_owner_gated` | `deferred` / `finance_owner_gated` | `tool-gateway/src/class-c-coverage.ts:83`; K; HARD_EXTERNAL_BLOCKER; A-I2: ingen adapter |
| `finance_wallester.update_spend_policy` | `finance_owner_gated` | `deferred` / `finance_owner_gated` | `tool-gateway/src/class-c-coverage.ts:84`; K; HARD_EXTERNAL_BLOCKER; NOT VERIFIED |
| `github.cancel_workflow_run` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:85`; K; asynkron avbrytelse, krever pollestrategi |
| `github.comment_on_issue` | `no_readback_action` | `covered` | `tool-gateway/src/class-c-adapter-github.ts:219`, `tool-gateway/src/class-c-coverage.ts:86`; T, U, K |
| `github.dispatch_workflow` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:88`; K; `return_run_details` finnes nå; krever transportendring kun i enforce + async-semantikk |
| `github.rerun_workflow_run` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:89`; K; asynkron kjøring, krever pollestrategi |
| `google_veo.generate_video` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:90`; K; betalt, asynkron jobb uten statuslesing |
| `growth.conclude_experiment` | `sibling_of_covered` | `covered` | `growth/src/class-c-adapter-experiment.ts:137`, `tool-gateway/src/class-c-coverage.ts:91`; GA, FG, U, K |
| `growth.set_experiment_status` | `sibling_of_covered` | `covered` | `growth/src/class-c-adapter-experiment.ts:51`, `tool-gateway/src/class-c-coverage.ts:93`; GA, FG, U, K |
| `higgsfield.generate_video` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:110`; K; betalt, asynkron jobb uten statuslesing |
| `kling.generate_video` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:111`; K; betalt, asynkron jobb uten statuslesing |
| `make.run_scenario` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:112`; K; `executionId` finnes; transport og lesing mangler |
| `n8n.activate_workflow` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:113`; K; API i overgang (`activate` til `publish`, `active` til `activeVersionId`) |
| `n8n.deactivate_workflow` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:114`; K; som over |
| `openai_images.generate_image` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:115`; K; betalt, jobb uten statuslesing |
| `operations.escalate_task` | `sibling_of_covered` | `covered` | `operations/src/class-c-adapter.ts:55`, `tool-gateway/src/class-c-coverage.ts:116`; U, F, K |
| `operations.set_status` | `sibling_of_covered` | `covered` | `operations/src/class-c-adapter.ts:20`, `tool-gateway/src/class-c-coverage.ts:117`; U, F, K |
| `product.set_status` | `sibling_of_covered` | `covered` | `product/src/class-c-adapter.ts:14`, `tool-gateway/src/class-c-coverage.ts:124`; U, F, K |
| `runway.generate_video` | `async_effect` | `deferred` / `async_effect` | `tool-gateway/src/class-c-coverage.ts:125`; K; betalt, asynkron jobb uten statuslesing |
| `situations.clear_autonomy_policy` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:126`; K; ingen revisjon; innstramming: A-I2, aldri blokkerbar |
| `situations.release_stuck_act_claim` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:129`; K; ingen revisjon; ingen lesing av én reservasjon |
| `situations.remove_subscription` | `internal_registration` | `internal_audited` | `tool-gateway/src/class-c-coverage.ts:130`; AG |
| `situations.reset_rule_tuning` | `internal_registration` | `internal_audited` | `tool-gateway/src/class-c-coverage.ts:131`; AG |
| `situations.set_autonomy_policy` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:132`; K; ingen revisjon i samme transaksjon; adapter via `list_autonomy_policies` mulig |
| `situations.set_critical_quiet_bypass` | `internal_registration` | `internal_audited` | `tool-gateway/src/class-c-coverage.ts:133`; AG |
| `situations.set_notification_policy` | `internal_registration` | `deferred` / `internal_registration` | `tool-gateway/src/class-c-coverage.ts:134`; K; ingen revisjon i samme transaksjon; adapter via `get_notification_policy` mulig |
| `situations.set_subscription_enabled` | `internal_registration` | `internal_audited` | `tool-gateway/src/class-c-coverage.ts:135`; AG |
| `situations.subscribe` | `internal_registration` | `internal_audited` | `tool-gateway/src/class-c-coverage.ts:136`; AG |
| `slack.notify` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:139`; K; lesing krever historikk-scopes (nytt eier-samtykke) |
| `support.reply` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:140`; K; dekkes av klasse D-kjeden for nøstet `email.send` |
| `telnyx.notify` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:141`; K; ingen lesing av levert melding; Telnyx NOT VERIFIED |
| `twilio.notify` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:142`; K; lesing finnes, men status er asynkron (akseptert, ikke levert) |
| `vercel.promote_deployment` | `effect_not_observable` | `deferred` / `effect_not_observable` | `tool-gateway/src/class-c-coverage.ts:143`; K; uobserverbar produksjonspeker (`readySubstate` ikke normalisert), asynkron |
| `vercel.rollback_deployment` | `effect_not_observable` | `deferred` / `effect_not_observable` | `tool-gateway/src/class-c-coverage.ts:144`; K; som promote |
| `vercel.upsert_env` | `effect_not_observable` | `covered` | `tool-gateway/src/class-c-adapter-vercel.ts:95`, `tool-gateway/src/class-c-coverage.ts:145`; T, U, K |
| `whatsapp.notify` | `no_readback_action` | `deferred` / `no_readback_action` | `tool-gateway/src/class-c-coverage.ts:146`; K; status kun via webhooks; GET NOT VERIFIED |
| `drive.untrash` | `ny handling` | `covered` | `tool-gateway/src/class-c-adapter-drive.ts:296`, `tool-gateway/src/class-c-coverage.ts:149`; T, U, K |

## 9. Flagg, utrulling og rollback

`JARVIS_CLASS_C_PIPELINE=off|observe|enforce` (som i AUTH2a, §3 og §11 i [WPAUTH2A_CLASS_C.md](WPAUTH2A_CLASS_C.md); utelatt eller ukjent verdi er `off`). AUTH2b har INGEN nye flagg og ingen migrasjon. Oppstartsloggen `class_c_pipeline` lister nå **28** adapternøkler i stedet for åtte, og med flagget `observe` eller `enforce` registreres i tillegg de to utvidelsesverktøyene (api og worker likt).

**Utrulling (alle eierhandlinger på NAS er `NOT VERIFIED`: ikke kjørt her):**
1. Deploy som vanlig (AV): ingenting endres; loggene har ingen `class_c_pipeline`-linje, og verktøyregisteret er identisk med main.
2. Test-/sandbox-ressurser først (skaderadius; sier ingenting om produksjonens tilgangsnivå): et testrepo med et testissue (GitHub), en testmappe i Drive, et testprosjekt med mål `development` (Vercel), en testkontakt og en testkanal (comms), og en testlead, testmulighet, testoppgave, testprodukt, testkontrakt og testeksperiment (domenehandlingene).
3. `observe` i minst en uke: sett flagget i `.env`, restart api OG worker, bekreft linjen `class_c_pipeline` med 28 nøkler i begge, kjør hver nye handling mot testressursene og les `class_c` med spørringene i AUTH2a §6. Hvert verdikt skal være `verified` (merk `coverage.complete=false` for `vercel.upsert_env`, `github.comment_on_issue`, `comms.*` og de andre med `unobservable`); hver `mismatch`, `unverified` og `would_block` skal kunne forklares. Hver nye adapter koster 0 til 3 lesinger før og 1 etter, pluss høyst ÉN gjentatt readback.
4. `enforce` først når `observe` har gått uten uforklarte `would_block`. Merk: et ulesbart mål blokkerer i `enforce` (fail-lukket); en handling som ikke bekreftes får `unverified` og kan ikke gjenbrukes med samme idempotensnøkkel.
5. Kontroller scope-påstandene i §7 mot eierens faktiske tokens (`NOT VERIFIED`) før en handling mot en ekte ressurs kjøres.

**Rollback av kode:** fjern flagget (eller `off`) og restart api og worker: gatewayen og verktøyregisteret er da identiske med main. Ingen migrasjon må rulles tilbake; ledger og audit beholder radene. **Rollback av en leverandøreffekt:** pipelinen utfører aldri rollback selv; `rollback.steps` i `class_c` er ferdige kall (`business.update_lead_status`, `drive.trash`, `drive.untrash`, `comms.contacts_delete`, `growth.set_experiment_status` osv., se §2 og §3) som eieren (eller Jarvis som et nytt, vanlig klasse C-kall) utfører; `kind: manual` betyr at verdier må hentes fra leverandørens eller tjenestens historikk (`business_change_log`, `operations_task_events`).

## 10. Kjente hull (`DEFERRED` og `PARTIAL`), Q-forslag, D-526 og programkonflikter

| Hull | Status | Årsak og neste steg | Q |
|---|---|---|---|
| `supportsAllDrives` for delte stasjoner | `PARTIAL`, `NOT VERIFIED` | motstridende offisielle sider (S8 mot referansen); send parameteren flaggstyrt og test i en delt stasjon | A |
| `list_pull_requests` uten filter og paginering | `PARTIAL` | bruk `state=open&head=eier:gren` (dokumentert, S3) i stedet for å liste side 1 | B |
| slett-handlinger (GitHub-kommentar, Vercel env, Drive permanent) | `DEFERRED` | kapabiliteten finnes hos leverandøren (D-41), men ville vært klasse D; ingen handling i registeret | C |
| `async_effect` (9: workflow dispatch, rerun, cancel, Make, video og bilde) | `DEFERRED` | pipelinen mangler en `accepted`/`eventual`-semantikk med frist (kjerneendring, egen pakke); GitHub `return_run_details` (S5) gjør `dispatch_workflow` mulig først, og krever en transportendring KUN i enforce-konteksten (ellers endres flagg-AV-atferden) | D |
| Vercel `promote` og `rollback` | `DEFERRED` | normaliser `readySubstate` i `read_deployment` (flaggstyrt lesing) og en pollestrategi (S12) | E |
| `vercel.upsert_env`: verdien er uobserverbar (`PARTIAL` by design) | `PARTIAL` | `verified` med `coverage.complete=false` (nå) eller strengere `unverified`? og typen `sensitive` (write-only, S10) | F |
| `calendar.create_event` | `DEFERRED` | skrivesti i live-transporten + eier-samtykke til skrivescope (S13) + klientvalgt hendelses-id for idempotens | G |
| meldingsvarsler (Slack, Twilio, Telnyx, WhatsApp, Discord) | `DEFERRED` | Slack krever historikk-scopes (nytt samtykke); Twilio gir kun akseptert, ikke levert; WhatsApp kun webhooks; Telnyx `NOT VERIFIED` | H |
| `n8n.activate_workflow`, `n8n.deactivate_workflow` | `DEFERRED` | bytt til `/publish` og en normalisert `get_workflow` (`activeVersionId`, S15) | I |
| `business.complete_followup`, `business.cancel_followup` | `DEFERRED` | design klart: klasse A utvidelsesverktøy `business.get_followup` (transport og service-projeksjon uten tittel) og et adapterpar; `UPDATE ... WHERE status='open'` gir stille `null`, så adapteren må blokkere ikke-åpne | J |
| ti `internal_registration` (§4) | `DEFERRED` | enten revisjon i samme transaksjon i tjenesten (egen pakke, endrer atferd med flagg AV) eller adaptere via eksisterende lesinger | K |
| `github.get_issue_comment` og `drive.untrash` i chatten | `PARTIAL` | står ikke i `CHAT_ACT_TIER`/`CHAT_READ_TIER` (fail-lukket) | L |
| finans (7) | `HARD_EXTERNAL_BLOCKER`, `NOT VERIFIED` | §6 | M |
| innstramminger som eksplisitt eierregel | forslag | §5 | N |
| `comms.contacts_sync`, `support.reply`, `cloudflare.purge_cache` | `DEFERRED` | ingen enkeltpost å lese / dekket av klasse D-kjeden / ingen dokumentert lesing: ingen adapter mulig nå | - |
| minste Drive-scope for ren trash/untrash og GitHub-tillatelser for klassiske tokens | `NOT VERIFIED` | ikke funnet i kildene | - |
| nøyaktige scopes for Vercel-tokens, Make, Telnyx og Cloudflare | `NOT VERIFIED` | ikke funnet i kildene | - |

**Q-forslag** (bokstavene over; lead gir ID-er): A skal Drive-kall sende `supportsAllDrives=true`? B skal `open_pr_exists` bruke `head`/`state`-filter? C skal klasse D-slettehandlinger registreres (D-41)? D skal pipelinen få async-semantikk (`accepted` med frist)? E skal `read_deployment` utvides med `readySubstate`? F skal verdiløse (uobserverbare) skrivinger være `verified` eller `unverified`, og skal `sensitive` brukes? G eier-samtykke og skrivesti for kalender? H hvilke meldingsvarsler trenger readback (og Slack-historikkscopes)? I n8n `/publish` og `get_workflow`? J bygg `business.get_followup` og adapterparet? K revisjon i tjenestene eller adaptere for de ti? L gi chatten de to nye verktøyene? M finans: når, med hvilke sandkasse-credentials, og skal `unfreeze_card` få en blokkerende adapter? N legge de fem innstrammingene i eierlisten?

**D-526 (forslag):** WP-AUTH2b: (1) 17 `sibling_of_covered` er `covered` med domene-/familieadaptere; adaptergrensesnittet er uendret (`data: null` uttrykker «borte»); (2) D-41-kapabilitet: `vercel.upsert_env`, `github.comment_on_issue` (+ ny klasse A `github.get_issue_comment`) og ny klasse C `drive.untrash` (rollback for `drive.trash` er et ferdig kall); utvidelsesverktøyene er flaggstyrte (kun med `JARVIS_CLASS_C_PIPELINE` ulik `off`) og ikke i chattens trinn; (3) ny status `internal_audited` (6 handlinger) med AST-vakt: readback = tjenestens egen transaksjonelle revisjonsrad i samme transaksjon, og vakten feller tapt bevis; (4) A-I2: de 15 kontrolleffekt-handlingene utenfor eierlisten får ingen adapter (pinnet); (5) finans ikke bygget (`HARD_EXTERNAL_BLOCKER`); (6) 41 gjenværende `deferred` har målte, konkrete begrunnelser og kapabilitetsaudit (WebSearch-lest, `NOT VERIFIED` mot ekte leverandører); flagg uendret AV, ingen migrasjon, `CORE_DEPENDENCY_DECISION_REQUIRED=false`.

**`PROGRAM_CONFLICT_KANDIDATER`** (HF1-HF6 er adoptert, D-523, men ingen sikkerhetsregel er erstattet; den TRYGGE varianten er bygget): (1) D-41 «maksimal kapabilitet» mot DORMANT-kravet: `drive.untrash` og `github.get_issue_comment` finnes kun med flagget på (en alltid-på-registrering krever en egen differensialoppdatering); (2) statusen `internal_audited` er en femte status utenfor AUTH2a sin firestatus-modell; (3) A-I2: ingen adapter for 15 kontrolleffekt-handlinger, mot en plantekst som kan kreve adapter for alle klasse C; (4) finans ikke bygget (`HARD_EXTERNAL_BLOCKER`), mot et eventuelt krav om full klasse C-dekning.

## 11. Tester og mutanter (bevis, ikke påstand)

Ikke-DB (kan kjøres som root): `pnpm exec vitest run --maxWorkers=2 apps/api/test/wpauth2b-class-c-adapters-unit.test.ts apps/api/test/wpauth2b-internal-audit-guard.test.ts apps/api/test/wpauth2b-class-c-extension-parity.test.ts modules/tool-gateway/test/wpauth2b-class-c-extension-registry.test.ts apps/api/test/wpauth2a-class-c-coverage.test.ts apps/api/test/wpauth2a-class-c-wiring.test.ts apps/api/test/wpauth2a-class-c-runbook.test.ts apps/api/test/wpauth2a-fix1-guards.test.ts apps/api/test/wph1-flag-off-selection-baseline.test.ts apps/api/test/wph2-flag-off-main-parity.test.ts apps/api/test/wpt1-idempotency-decisions.test.ts apps/api/test/part3-tool-manifest.test.ts apps/api/test/part3-chat-act-tier.test.ts` (13 filer; de fem siste er flagg-AV-baselinene som viser at verktøyregisteret og chattens trinn er uendret med flagget AV)

DB-tester (embedded Postgres; kjør som vanlig bruker, ikke root, høyst to arbeidere): `pnpm exec vitest run --maxWorkers=2 apps/api/test/wpauth2b-class-c-flow.test.ts apps/api/test/wpauth2b-class-c-flow-growth.test.ts modules/tool-gateway/test/wpauth2b-class-c-adapters.test.ts modules/comms/test/wpauth2b-class-c-adapter.test.ts modules/growth/test/wpauth2a-class-c-adapter.test.ts modules/growth/test/wpauth2a-fix1-adapter.test.ts modules/business/test/wpauth2a-class-c-adapter.test.ts modules/business/test/wpauth2a-fix1-adapter.test.ts modules/tool-gateway/test/wpauth2a-flag-off-differential.test.ts modules/tool-gateway/test/wpauth2a-fix1-flagoff.test.ts modules/tool-gateway/test/wpauth2a-fix2-github-transport.test.ts modules/tool-gateway/test/wpauth2a-class-c-adapters.test.ts modules/tool-gateway/test/wpauth2a-class-c-adapters-unit.test.ts modules/tool-gateway/test/wpauth2a-class-c-core.test.ts modules/tool-gateway/test/wpauth2a-class-c-gateway.test.ts` (15 filer)

**Flyten** (BUILDER_COMMON §7): `wpauth2b-class-c-flow.test.ts` og `wpauth2b-class-c-flow-growth.test.ts` kjører de nye adapterne gjennom HELE `ToolGateway.execute()` med `JARVIS_CLASS_C_PIPELINE` AV, `observe` og `enforce` mot embedded Postgres og de ekte `class-c-wiring.ts`-radene (ikke en testkopi): ledger- og audit-rader, readback, `mismatch` og `unverified`, replay med samme idempotensnøkkel, tenant-isolasjon og rollback-planer som utføres gjennom samme gateway; test E feller en NY klasse C-handling uten stilling og viser at en handling uten adapter ikke berøres av pipelinen. `wpauth2b-class-c-adapters.test.ts` kjører de tre D-41-adapterne og `drive.create_folder` mot de ekte transportene (`GoogleDriveTransport`, `GithubTransport`, `VercelTransport`) med fake-leverandør.

**Mutanter** (kjørt med leads verktøy `mutpg.py`: én mutant om gangen, testene kjøres som vanlig bruker, kildefilen gjenopprettes byte-lik; `old` må forekomme nøyaktig én gang). **99 mutanter** i den nye koden og vaktene: **91 ble drept av de opprinnelige testene, 8 overlevde**. Alle 8 avslørte et hull i en TEST (ikke en feil i kilden); hver er forklart under, testen er skjerpet, og mutanten er kjørt på nytt og **drept (99 av 99)**. Ingen mutant er stilltiende utelatt, og ingen er forklart bort som «ekvivalent» uten en test som viser det.

Forkortelser (U, T, K og AG som i §8): **R** `modules/tool-gateway/test/wpauth2b-class-c-extension-registry.test.ts` · **P** `apps/api/test/wpauth2b-class-c-extension-parity.test.ts` · **W** `apps/api/test/wpauth2a-class-c-wiring.test.ts` · **FG1** `apps/api/test/wpauth2a-fix1-guards.test.ts`. Mutantene i `T` (transportlaget) og `AG` (tjenestene bak `internal_audited`) rører den ekte produksjonskoden, ikke bare adapterne.

| Overlevde (runde 1) | Hvorfor den overlevde | Skjerpet test (runde 2: drept) |
|---|---|---|
| V16 avtrykket av andre nøkler uten sortering av mål | ingen test lot leverandøren levere samme mål i en annen rekkefølge; en slik omorganisering ville gitt et falskt `mismatch` | U: «andre nøkler: en annen REKKEFØLGE … er ikke en endring, men et annet SETT av mål er det» |
| V19 `judge` blokkerer ikke en ulesbar liste | grenen kan ikke nås gjennom pipelinen: `before.snapshot` kjøres FØR `judge` og kaster `class_c_vercel_env_unreadable` for samme tilstand (`class-c-pipeline.ts:566` og `:569`); grenen er beholdt som dybdeforsvar (fail-lukket om rekkefølgen endres), men var ubevist | U: `judge` kalt direkte (ulesbar, manglende og feilet lesing blokkerer; lesbar gir kun `key_exists`) |
| G10 rollback-merknaden uten kommentar-id | testen sjekket «9001», som også står i lenken; ikke diskriminerende | U: eksakt merknadstekst «Fjern kommentar 9001 på issue/PR 7» |
| D05 `parents` uendret fjernet fra `drive.untrash` | ekvivalent for verdiktet (en endring på en sti uten forventning er alltid `unexpected_change`, `class-c-pipeline.ts:693`), men `coverage.checked` (hva `verified` hevder å dekke) mistet en sti, og det ble ikke kontrollert | U: `coverage.checked` er nøyaktig `trashed`, `name`, `parents` |
| D11 `drive.create_folder` med `unobservable: ["content"]` | ingen test leste `coverage.complete` for mapper | U: `complete: true`, `unobservable: []` og de fem sjekkede stiene |
| P04 `Date`-tidsstempel ikke gjenkjent som «lukket» | testtittelen lovet «Date eller streng», men fixturen brukte kun strenger (Postgres gir `Date`) | U: `Date` (gyldig) gir `verified`, ugyldig `Date` gir `mismatch` |
| O03 ukjent eskaleringsnivå blokkerer ikke | testen krevde kun «ikke verified», som også holder uten blokken | U: `class_c_preflight_invalid:unknown_escalation_level` i enforce; i observe `would_block` og `unverified` |
| A04 AST-beviset godtok enhver funksjon som transaksjonshjelper | ingen negativ fixture med riktig form (`f(pool, t, async (klient) => { await writeAudit(klient …) })`) men en funksjon som ikke er en transaksjonshjelper | AG: fixture `notAWrapper` feller |

| ID | Fil (relativt til `modules/`) | Mutasjon | Tester | Utfall |
|---|---|---|---|---|
| V01 | `tool-gateway/src/class-c-adapter-vercel.ts` | validate: prosjektlengde 200 -> 201 | U | drept |
| V02 | `tool-gateway/src/class-c-adapter-vercel.ts` | validate: nøkkellengde 128 -> 129 | U | drept |
| V03 | `tool-gateway/src/class-c-adapter-vercel.ts` | validate: verdi må være streng -> kun definert | U | drept |
| V04 | `tool-gateway/src/class-c-adapter-vercel.ts` | validate: tom målliste godtas | U | drept |
| V05 | `tool-gateway/src/class-c-adapter-vercel.ts` | validate: ukjent mål godtas | U | drept |
| V06 | `tool-gateway/src/class-c-adapter-vercel.ts` | validate: sensitive boolsk -> streng | U | drept |
| V07 | `tool-gateway/src/class-c-adapter-vercel.ts` | covers_requested: every -> some | U | drept |
| V08 | `tool-gateway/src/class-c-adapter-vercel.ts` | expect: others.digest fjernet | U | drept |
| V09 | `tool-gateway/src/class-c-adapter-vercel.ts` | expect: others.count fjernet | U | drept |
| V10 | `tool-gateway/src/class-c-adapter-vercel.ts` | unobservable: value fjernet | U | drept |
| V11 | `tool-gateway/src/class-c-adapter-vercel.ts` | tolerated: key.targets fjernet | U | drept |
| V12 | `tool-gateway/src/class-c-adapter-vercel.ts` | rollback: present-greinen snudd | U | drept |
| V13 | `tool-gateway/src/class-c-adapter-vercel.ts` | others inkluderer egen nøkkel | U | drept |
| V14 | `tool-gateway/src/class-c-adapter-vercel.ts` | entriesOf: mål-typesjekk fjernet | U | drept |
| V15 | `tool-gateway/src/class-c-adapter-vercel.ts` | digest uten type | U | drept |
| V16 | `tool-gateway/src/class-c-adapter-vercel.ts` | digest uten sortering av mål | U | OVERLEVDE, drept etter skjerpet test |
| V17 | `tool-gateway/src/class-c-adapter-vercel.ts` | mål: kun første oppføring | U | drept |
| V18 | `tool-gateway/src/class-c-adapter-vercel.ts` | judge: key_exists-advarsel snudd | U | drept |
| V19 | `tool-gateway/src/class-c-adapter-vercel.ts` | judge: env_list_unreadable (utilgjengelig gren via pipelinen) | U | OVERLEVDE, drept etter skjerpet test |
| V20 | `tool-gateway/src/class-c-adapter-vercel.ts` | requestedTargets: utelatt = alle tre -> ingen | U | drept |
| G01 | `tool-gateway/src/class-c-adapter-github.ts` | issue-nummer 10 -> 11 sifre | U | drept |
| G02 | `tool-gateway/src/class-c-adapter-github.ts` | kommentar-id 20 -> 21 sifre | U | drept |
| G03 | `tool-gateway/src/class-c-adapter-github.ts` | validate: blank tekst godtas | U | drept |
| G04 | `tool-gateway/src/class-c-adapter-github.ts` | unobservable: body fjernet | U | drept |
| G05 | `tool-gateway/src/class-c-adapter-github.ts` | expect: comment.issue_number fjernet | U | drept |
| G06 | `tool-gateway/src/class-c-adapter-github.ts` | expect: comment.id fjernet | U | drept |
| G07 | `tool-gateway/src/class-c-adapter-github.ts` | bevis: body_matches_request alltid sann | U | drept |
| G08 | `tool-gateway/src/class-c-adapter-github.ts` | after.reads: id-mønster fjernet | U | drept |
| G09 | `tool-gateway/src/class-c-adapter-github.ts` | snapshot: id-typesjekk fjernet | U | drept |
| G10 | `tool-gateway/src/class-c-adapter-github.ts` | rollback-notat uten id | U | OVERLEVDE, drept etter skjerpet test |
| G11 | `tool-gateway/src/class-c-adapter-github.ts` | rollback-notat uten lenke | U | drept |
| G12 | `tool-gateway/src/class-c-adapter-github.ts` | validate: repo-sjekk fjernet | U | drept |
| D01 | `tool-gateway/src/class-c-adapter-drive.ts` | untrash: expectTrashed false | U | drept |
| D02 | `tool-gateway/src/class-c-adapter-drive.ts` | untrash: not_trashed-advarsel snudd | U | drept |
| D03 | `tool-gateway/src/class-c-adapter-drive.ts` | trash-rollback: untrash -> trash | U | drept |
| D04 | `tool-gateway/src/class-c-adapter-drive.ts` | untrash-rollback: trash -> untrash | U | drept |
| D05 | `tool-gateway/src/class-c-adapter-drive.ts` | untrash expect: parents fjernet | U | OVERLEVDE, drept etter skjerpet test |
| D06 | `tool-gateway/src/class-c-adapter-drive.ts` | untrash expect: trashed=true | U | drept |
| D07 | `tool-gateway/src/class-c-adapter-drive.ts` | create_folder: mappetype ikke forventet | U | drept |
| D08 | `tool-gateway/src/class-c-adapter-drive.ts` | untrash-rollback: none-greinen snudd | U | drept |
| D09 | `tool-gateway/src/class-c-adapter-drive.ts` | untrash: validate fjernet | U | drept |
| D10 | `tool-gateway/src/class-c-adapter-drive.ts` | trash-rollback: none-greinen snudd | U | drept |
| D11 | `tool-gateway/src/class-c-adapter-drive.ts` | create_folder: content uobserverbart | U | OVERLEVDE, drept etter skjerpet test |
| E01 | `tool-gateway/src/class-c-extension-tools.ts` | classCExtensionsEnabled snudd | R, P | drept |
| E02 | `tool-gateway/src/class-c-extension-tools.ts` | get_issue_comment: klasse A -> C | R, P | drept |
| E03 | `tool-gateway/src/class-c-extension-tools.ts` | get_issue_comment: scope read -> write | R, P | drept |
| E04 | `tool-gateway/src/class-c-extension-tools.ts` | drive.untrash: preflight_action fjernet | R, P | drept |
| E05 | `tool-gateway/src/class-c-extension-tools.ts` | get_issue_comment: output_trust untrusted -> internal | R, P | drept |
| E06 | `tool-gateway/src/class-c-extension-tools.ts` | get_issue_comment: idempotent_external false | R, P | drept |
| E07 | `tool-gateway/src/class-c-extension-tools.ts` | nøklene: drive.untrash fjernet fra konstanten | R, P | drept |
| I01 | `tool-gateway/src/integrations.ts` | registrering: alltid på uten opsjon | R, P | drept |
| I02 | `tool-gateway/src/integrations.ts` | registrering: opsjonen ignoreres | R, P | drept |
| C01 | `tool-gateway/src/class-c-coverage.ts` | regel: internal_audited uten bevis | K, AG | drept |
| C02 | `tool-gateway/src/class-c-coverage.ts` | regel: bevis på annen status | K, AG | drept |
| C03 | `tool-gateway/src/class-c-coverage.ts` | minste begrunnelseslengde 40 -> 4 | K, AG | drept |
| C04 | `tool-gateway/src/class-c-coverage.ts` | regel: adapter uten covered | K, AG | drept |
| C05 | `tool-gateway/src/class-c-coverage.ts` | manifest: bevis peker på ukjent metode | AG | drept |
| C06 | `tool-gateway/src/class-c-coverage.ts` | manifest: bevis peker på feil fil | AG | drept |
| L01 | `tool-gateway/src/class-c-adapters.ts` | adapterliste: vercel fjernet | W, K, FG1 | drept |
| L02 | `tool-gateway/src/class-c-adapter-drive.ts` | drive-liste: untrash fjernet | W, K, FG1 | drept |
| W01 | `apps/api/src/class-c-wiring.ts` | kobling: comms-adaptere fjernet | W, K, FG1 | drept |
| P01 | `tool-gateway/src/class-c-adapter-status-machine.ts` | statusmaskin: ulovlig overgang blokkeres ikke | U | drept |
| P02 | `tool-gateway/src/class-c-adapter-status-machine.ts` | statusmaskin: closed alltid uendret | U | drept |
| P03 | `tool-gateway/src/class-c-adapter-status-machine.ts` | statusmaskin: rollback ignorerer lovlighet | U | drept |
| P04 | `tool-gateway/src/class-c-adapter-status-machine.ts` | statusmaskin: Date-tidsstempel ikke gjenkjent | U | OVERLEVDE, drept etter skjerpet test |
| P05 | `tool-gateway/src/class-c-adapter-status-machine.ts` | statusmaskin: ukjent status avvises ikke | U | drept |
| P06 | `tool-gateway/src/class-c-adapter-status-machine.ts` | statusmaskin: ukjent nåstatus blokkerer ikke | U | drept |
| P07 | `tool-gateway/src/class-c-adapter-status-machine.ts` | statusmaskin: rollback none for lik status fjernet | U | drept |
| B01 | `business/src/class-c-adapter-pipeline.ts` | sletting: tjenestens bekreftelse ikke forventet | U | drept |
| B02 | `business/src/class-c-adapter-pipeline.ts` | sletting: rad som ikke finnes blokkerer ikke | U | drept |
| B03 | `business/src/class-c-adapter-pipeline.ts` | stadium: closed følger ikke terminalregelen | U | drept |
| B04 | `business/src/class-c-adapter-pipeline.ts` | close: already_closed-advarsel fjernet | U | drept |
| B05 | `business/src/class-c-adapter-open-loops.ts` | open loop: ikke-åpen blokkerer ikke | U | drept |
| B06 | `business/src/class-c-adapter-open-loops.ts` | open loop: løsningsgrunn-flagg ikke forventet | U | drept |
| X01 | `growth/src/class-c-adapter-experiment.ts` | eksperiment: lukket blokkerer ikke | U | drept |
| X02 | `growth/src/class-c-adapter-experiment.ts` | eksperiment: outcome_winner ikke tolerert | U | drept |
| X03 | `growth/src/class-c-adapter-experiment.ts` | eksperiment: vinner utenfor eksperimentet godtas | U | drept |
| X04 | `growth/src/class-c-adapter-experiment.ts` | eksperiment: ulovlig overgang blokkeres ikke | U | drept |
| O01 | `operations/src/class-c-adapter.ts` | eskalering: nivå +2 | U | drept |
| O02 | `operations/src/class-c-adapter.ts` | eskalering: escalated_to ikke tolerert | U | drept |
| O03 | `operations/src/class-c-adapter.ts` | eskalering: ukjent nivå blokkerer ikke | U | OVERLEVDE, drept etter skjerpet test |
| M01 | `comms/src/class-c-adapter.ts` | kontakt: etag-konflikt blokkerer ikke | U | drept |
| M02 | `comms/src/class-c-adapter.ts` | edit_message: meldingstekst ikke uobserverbar | U | drept |
| M03 | `comms/src/class-c-adapter.ts` | edit_message: bekreftelse snudd | U | drept |
| M04 | `comms/src/class-c-adapter.ts` | contacts_create: e-postavtrykk ikke forventet | U | drept |
| M05 | `comms/src/class-c-adapter.ts` | contacts_update: ukjent kontakt blokkerer ikke | U | drept |
| T01 | `tool-gateway/src/live-transports.ts` | transport: untrash sender trashed=true | T | drept |
| T02 | `tool-gateway/src/live-transports.ts` | transport: issue-nummer ikke returnert | T | drept |
| T03 | `tool-gateway/src/live-transports.ts` | transport: avtrykk 12 -> 11 tegn | T | drept |
| S01 | `situations/src/subscriptions.ts` | tjeneste: subscribe awaiter ikke revisjonen | AG | drept |
| S02 | `situations/src/service.ts` | tjeneste: bypass-revisjon mot annen tilkobling | AG | drept |
| S03 | `situations/src/tuning.ts` | tjeneste: resetTuning awaiter ikke revisjonen | AG | drept |
| S04 | `apps/api/src/evolution-decisions.ts` | tjeneste: evolusjonsvedtak awaiter ikke revisjonen | AG | drept |
| A01 | `apps/api/test/support/audit-proof-ast.ts` | AST: enhver this.x(klient) teller som revisjon | AG | drept |
| A02 | `apps/api/test/support/audit-proof-ast.ts` | AST: første argument trenger ikke være transaksjonsklienten | AG | drept |
| A03 | `apps/api/test/support/audit-proof-ast.ts` | AST: awaitkravet fjernet | AG | drept |
| A04 | `apps/api/test/support/audit-proof-ast.ts` | AST: enhver kallende funksjon teller som transaksjonshjelper | AG | OVERLEVDE, drept etter skjerpet test |
| A05 | `apps/api/test/support/audit-proof-ast.ts` | AST: writeAudit-importkravet fjernet | AG | drept |
| A06 | `apps/api/test/support/audit-proof-ast.ts` | AST: transaksjonshjelperens modul sjekkes ikke | AG | drept |

**Testantall** (de to kommandoene over, kjørt på den endelige koden som vanlig bruker): ikke-DB-settet **240 bestått** i 13 filer (adapterenhetstesten 78, AST-vakten 15, dekningsvakten 20, koblingstesten 10, fix1-vaktene 18, utvidelsesregisteret 11, API/worker-paritet 4, drift-testen for begge runbookene 11, og flagg-AV-baselinene 7 + 12 + 12 + 32 + 10); DB-settet **319 bestått, 3 hoppet over** (eksisterende `skip`-er, ikke mine) i 15 filer. Andre forbrukere av verktøyregisteret og connector-registeret (14 filer, **341 bestått**, kjørt som vanlig bruker; flagg AV): `part3-chat-read-tier`, `wph1-restricted-tools-invariant`, `drive-runtime-wiring`, `wph2-control-tools`, `wph0-control-tool-surface`, `d416-chat-delegation`, `wpd2-business-pipeline-surface`, `wpn1b-provider-tools`, `wpb3-evolution-approval-tools`, `wpf1-finance-actions-route`, `wph1-control-env` og connector-SDK-vaktene `guard`, `catalogue` og `contract-kit`. Statisk (alle exit 0): `pnpm -r --workspace-concurrency=2 run typecheck` (38 pakker), `pnpm lint` (kun én eldre advarsel i `business-tenant-provisioning.ts`, ikke min), `pnpm check:containment`, `eslint --max-warnings=0` på alle endrede filer (46) og gitleaks over `origin/main..HEAD` og over de ucommittede filene (ingen funn). Hele testsuiten er IKKE kjørt (lead verifiserer).
