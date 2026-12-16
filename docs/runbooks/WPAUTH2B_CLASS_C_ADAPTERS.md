# WP-AUTH2b: klasse C-adaptere, kapabilitetsaudit og dekningsstatus (runbook)

**Status:** bygget og testet lokalt (se §10), men **alt er `DORMANT`** (flagget `JARVIS_CLASS_C_PIPELINE` er AV som standard) og **`NOT VERIFIED`** mot ekte leverandører og NAS: ingen ekte GitHub-, Google-, Vercel- eller Slack-kall er gjort; alle adaptere er kjørt mot fake-leverandører og mot de ekte domenetjenestene (Postgres) i test. Pipelinen, modusene (`off`/`observe`/`enforce`), audit-objektet `class_c` og rollback-reglene er uendret og står i [WPAUTH2A_CLASS_C.md](WPAUTH2A_CLASS_C.md); dette dokumentet beskriver KUN det AUTH2b la til. Med flagget AV (eller `off`) er alt atferdslikt `main` (differensialtestene `wpauth2a-flag-off-differential`, `wpauth2a-fix1-flagoff` og `wpauth2a-fix2-github-transport` er uendret grønne). `observe` endrer aldri et utfall.

Regler som styrer dette arbeidet (CLAUDE.md): **D-41** (eier-tilkoblede integrasjoner bygges for maksimal nyttig leverandørkapabilitet; A-D er risikoklasser som styrer HVORDAN en handling utføres, aldri OM eieren har kapabiliteten) og **D-64** (Jarvis eier domenemodellen, tilstanden og resonneringen: tilstandsmaskinene, readback-kontraktene og rollback-planene bor i Jarvis-modulene og kan ikke flyttes til en leverandør). Ingen ny leverandør er innført (`CORE_DEPENDENCY_DECISION_REQUIRED=false`).

**Telleavvik (rapportert, ikke «rettet»):** ordren oppgir 67 utsatte handlinger; `origin/main` (`88791905`) hadde **66** (`sibling_of_covered` 17, `internal_registration` 16, `no_readback_action` 13, `async_effect` 9, `finance_owner_gated` 7, `effect_not_observable` 3, `no_live_write_transport` 1). Totalen er uendret 111 (8 `covered`, 16 `existing_chain`, 21 `owner_override`, 66 `deferred`). Ordren nevner også `apps/api/src/class-c-adapters.ts`; den filen finnes ikke: adapterne registreres i `apps/api/src/class-c-wiring.ts` og `modules/tool-gateway/src/class-c-adapters.ts` (gateway.ts og main.ts er ikke rørt).

## 1. Sammendrag: før og etter

| Kategori før | Antall | Etter AUTH2b |
|---|---|---|
| `sibling_of_covered` | 17 | **17 `covered`** (del 1, §2) |
| øvrige kategorier | 49 | se §3 til §5 (hver handling står i en egen tabell med årsak) |

Dekningsvakten (`wpauth2a-class-c-coverage.test.ts`, K6), tilleggsvaktene (`wpauth2a-fix1-guards.test.ts`) og drift-testen for AUTH2a-runbooken (`wpauth2a-class-c-runbook.test.ts`) er utvidet til de nye adapterne: en ny klasse C-handling uten stilling, en `covered` uten adapter og en adapter uten gyldige lesehandlinger feller fortsatt testene.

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

**Sletting uten grensesnittendring:** pipelinens `after.snapshot` kalles bare når alle påkrevde lesinger lyktes; en FEILET lesing gir `unverified` (`postcondition_unverified:readback_failed`) før adapteren ser noe. `{ok: true, data: null}` når adapteren som «raden finnes ikke». Et svar som verken er `null` eller et objekt kastes (`class_c_business_<art>_unreadable`) og blir aldri lest som «borte»; en slettemutasjon som bare er bekreftet av tjenesten, men der raden fortsatt finnes, gir `mismatch` (testet: «ack-only»-varianten).

**Identitet og isolasjon:** alle domenehandlingene bruker det interne credential-navnet `JARVIS_BUSINESS_INTERNAL_TOKEN` og tar `tenant_id` (og valgfri `memory_space`) som parametere; adapterne viderefører nøyaktig de samme feltene til lesingen som til mutasjonen (bevist med en annen tenant i flytestene: raden til en annen tenant er «ikke funnet» og blokkerer).

## 3. Del 2: D-41-kapabilitet (tre nye `covered`: `vercel.upsert_env`, `github.comment_on_issue`, `drive.untrash`)

| Handling | Lesing før og etter | Forventet diff | Rollback-plan | Kan ikke observeres |
|---|---|---|---|---|
| `vercel.upsert_env` | `vercel.list_env` (klasse A, finnes fra før) før og etter | nøkkelen finnes og dekker de ønskede målene; antall og avtrykk av ALLE andre nøkler er uendret (navn lagres ikke i bevis) | manuell (forrige verdi kan ikke leses; ingen slett-handling: DEFERRED) | **verdien** (`unobservable: value`, `coverage.complete=false`) |
| `github.comment_on_issue` | ingen før-lesing (ingen lesehandling for ett issue); etter: NY `github.get_issue_comment` (klasse A) på returnert id | kommentaren finnes, har returnert id og tilhører riktig issue/PR | manuell med id og lenke (slett-handling: DEFERRED; sletting er destruktiv) | **teksten** (kun avtrykk i `context.body_matches_request`) |
| `drive.untrash` | NY handling (utvidelsesverktøy): `drive.get_metadata` før og etter | `trashed` er usann; navn og foreldre uendret; ikke-slettet mål er en idempotent no-op (`not_trashed`) | `drive.trash` (ferdig kall) | - |

Rollback for `drive.trash` er dermed et ferdig kall mot `drive.untrash` (var manuell i AUTH2a). Utvidelsesverktøyene (`github.get_issue_comment`, `drive.untrash`) står i `modules/tool-gateway/src/class-c-extension-tools.ts` og registreres KUN når `JARVIS_CLASS_C_PIPELINE` er `observe` eller `enforce` (se §7).

## 4. Del 3: `internal_registration` og den nye statusen `internal_audited`

Se `apps/api/test/wpauth2b-internal-audit-guard.test.ts`: seks handlinger står som `internal_audited` (AST-bevist revisjon i samme transaksjon); ti står igjen som `deferred` med målt årsak (kartleggingen er selv vaktet).

## 7. Flagg og utrulling

`JARVIS_CLASS_C_PIPELINE=off|observe|enforce` (som i AUTH2a, §11 i [WPAUTH2A_CLASS_C.md](WPAUTH2A_CLASS_C.md)). Oppstartsloggen `class_c_pipeline` lister nå **28** adapternøkler i stedet for åtte. Utrulling: deploy som vanlig (AV), test-/sandbox-ressurser først (testrepo, testmappe, test-lead, testoppgave), `observe` i minst en uke og les `class_c` med spørringene i AUTH2a §6, deretter `enforce`. Alle eierhandlinger på NAS er `NOT VERIFIED` (ikke kjørt her). Nødutgang: fjern flagget og restart api og worker; ingen migrasjon må rulles tilbake (AUTH2b har ingen migrasjoner).

## 10. Tester

Ikke-DB (kan kjøres som root): `pnpm exec vitest run --maxWorkers=2 apps/api/test/wpauth2b-class-c-adapters-unit.test.ts apps/api/test/wpauth2a-class-c-coverage.test.ts apps/api/test/wpauth2a-class-c-wiring.test.ts apps/api/test/wpauth2a-class-c-runbook.test.ts apps/api/test/wpauth2a-fix1-guards.test.ts`

DB-tester (embedded Postgres; kjør som vanlig bruker, ikke root): `pnpm exec vitest run --maxWorkers=2 apps/api/test/wpauth2b-class-c-flow.test.ts modules/tool-gateway/test/wpauth2a-class-c-adapters.test.ts modules/growth/test/wpauth2a-class-c-adapter.test.ts modules/business/test/wpauth2a-class-c-adapter.test.ts modules/tool-gateway/test/wpauth2a-flag-off-differential.test.ts modules/tool-gateway/test/wpauth2a-fix1-flagoff.test.ts`
