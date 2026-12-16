# WP-H3 Minnesenter, worker-register og målinger (HF1-rest, UA-11 del 4) - slik bruker og verifiserer du det

**Formål:** lukke det H2-gjennomgangen og HF1-restene lot stå åpne: (1) funn **N2-N6** og **INFO a-e** fra H2-gjennomgangen, (2) **eksport og sletting av minne** fra Minne-senteret (JARVIS-060; bak eget flagg), (3) **ÉN felles worker-register**
(hjerteslag per prosess) i stedet for «det finnes ingen worker-hjerteslag», og (4) **måling av de permanent ukjente** (tilgjengelighet i prosent, ledig diskplass, tellere for hemmelighetsskanneren og skyskjermen) slik at de står som **MÅLT**
(metode og alder) eller eksplisitt **IKKE MÅLT** - aldri «i orden» uten en kilde.

**D-64 (Core vs Adapter):** ingen ny leverandør, ingen ny ekstern tjeneste og ingen ny avhengighet utenfor repoet (`@jarvis/erasure` er en intern workspace-pakke som api nå importerer). `CORE_DEPENDENCY_DECISION_REQUIRED=false`.

**Status (ærlige ord - ingenting er VERIFIED før du har kjørt NAS-stegene under; «testet hermetisk» er ikke «verifisert i drift»):**
| Del | Status | Merknad |
|---|---|---|
| N3, N4, N6, INFO b | **FIXED** (rettet i kode, testet hermetisk) | se «Funn fra H2-gjennomgangen» |
| N2, N5 | **ALLEREDE RETTET** på main av WP-N1b og WP-SEC2 (verifisert mot koden og testene her) | se «Funn fra H2-gjennomgangen» |
| INFO a | **AKSEPTERT** | additivt, del av main siden 102/H1 |
| INFO c | **DEFERRED** | flaggbevisst `OPTIONAL_TIER_KEYS`-assertion krever plumbing i både api og worker |
| INFO d | prosessnotat | baseline-fikstur festet til en eldre main-commit; H3 endrer ikke verktøyflaten |
| INFO e | **PARTIAL** | lease/oppetid strammet; «karantene», «spart tid» og «bruksfrekvens» er låst av eksisterende tester (eierbeslutning, se forslagene) |
| Worker-register + målinger (migrasjon 300) | **WIRED bak `JARVIS_WORKER_REGISTRY=on`, DORMANT som standard, NOT VERIFIED** | api og worker; vises i Drift, Agenter og Sikkerhet |
| Minne-eksport/slett-rute (`POST /owner/memory-data`, JARVIS-060) | **WIRED bak `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on`, DORMANT som standard, NOT VERIFIED** | api; eier + signert enhet + typet bekreftelse; se «Minne-eksport og sletting» |
| Flyttest av den ekte sammensetningen (`main.ts` + `worker-main.ts`) | **TESTET HERMETISK** (ikke «verifisert i drift») | `apps/api/test/wph3-flow-composition.test.ts` (23 tester); se «Flyttest» |
| Skannertelleren (`secret_scan_redactions`) | **FIXED i M4** (flyttesten fant at den strukturerte skanneren ikke ble talt) | se «Flyttest» |
| JX-matrisen, rad JX6-10 | **PARTIAL** (var NOT_BUILT) | worker-registeret finnes og leses av sentrene; `self_state_refresh` finnes ikke |
| P2g kontekstavledning | **BUILT_UNWIRED** (uendret, bevisst) | se «Det som IKKE er koblet» |

## Funn fra H2-gjennomgangen (N2-N6, INFO a-e)
| Funn | Status | Hva som gjelder nå | Bevis |
|---|---|---|---|
| **N2** `restrictFinance` i Sikkerhet-senteret | **ALLEREDE RETTET** (WP-N1b FIX-1/FIX-A) | `strict = restrict && financeGuard` og tillatelsesliste for frosne koblinger/tilbakekalte credentials/pauser | `wpn1b-finance-withheld` (FIX-A), `wph2-security-center-db` |
| **N3** dupliserte DPIA-dokumentstier ga falsk «ukjent» | **FIXED** | unike stier leses én gang; konkurrerende kall for samme sti deler ett utfall | `apps/api/test/wph3-privacy-n3-n4.test.ts` |
| **N4** tak og global lesegrense for DPIA-dokumenter | **FIXED** | høyst 50 rader og 10 dokumenter per rad, høyst 3 samtidige lesinger; avkortet leveres med `dpia:truncated` (aldri stille) | samme testfil |
| **N5** DPIA-etikett hvitliste | **ALLEREDE RETTET** (WP-SEC2, `safeDpiaLabel`) | kun hvitelistede etiketter vises | `wph2-privacy-doc-reader`, `wpsec2-*` |
| **N6** tilbakekall av autonomi-binding var ikke atomisk, ISO-dato og avkortingsmarkør | **FIXED** | sletting og revisjonsrad i SAMME transaksjon (`DELETE ... RETURNING` + hook); en manglende identitet gir `autonomy_clear_audit_identity_missing` og ruller tilbake; datoer er ISO; avkorting er en eksplisitt markør `[avkortet: N elementer til]` i stedet for stille kutt | `apps/api/test/wph3-n6-atomic-revoke-db.test.ts`, `wph2-autonomy-revoke` |
| **INFO b** `prov_*` på styringsjournalen må være uforanderlig | **FIXED** (migrasjon 301) | BEFORE UPDATE-trigger per tabell (`decision_log`, `scenarios`, `risks`, `goals`, `goal_key_results`; fast `search_path`) avviser en endring av `prov_*`-kolonnene etter innsetting (uansett rolle så lenge triggeren er aktiv; ikke en barriere mot en admin som bevisst deaktiverer den, eller mot fri SQL: endringer spores i `audit_events`) | `modules/governance/test/wph3-provenance-immutable-db.test.ts` |
| **INFO e** hverdagsord i intent-regex | **PARTIAL** | «lease» og «oppetid» krever nå en bestemt sammenheng; «karantene», «spart tid» og «bruksfrekvens» står urørt fordi `wph1-control-tools`/`wph2-control-tools` låser dem (eierbeslutning, se rapportens Q-forslag) | `apps/api/test/wph3-intent-everyday-words.test.ts` |

## Flagg og miljøvariabler (alle AV som standard; KUN den eksakte verdien `on` slår flaggene på)
| Variabel | Gjelder | Betydning |
|---|---|---|
| `JARVIS_WORKER_REGISTRY=on` | api OG worker (sett samme verdi begge steder) | slår på hjerteslagene og visningen i sentrene. Alt annet (også `true`, `1`, `ON`) er AV = identisk med main: ingen timer, ingen skriving, ingen observatør, ingen ny loggline, uendrede sentre |
| `JARVIS_WORKER_REGISTRY_INTERVAL_MS` | api og worker | hjerteslag-intervall, 1000..120000 ms, standard 30000. Utenfor intervallet eller ikke et heltall = oppstarten stopper (kun koden `interval_ms` i meldingen) |
| `JARVIS_DISK_PROBE_PATHS` | api og worker | diskmålinger som `etikett=/absolutt/sti,etikett2=/sti2` (maks 8; etikett `a-z0-9_-`, maks 24 tegn). Usatt = `root=/` (rotfilsystemet i containeren). **Kun etiketten og tallene lagres, aldri stien.** En ugyldig verdi stopper oppstarten (`disk_label`/`disk_path`/`disk_targets_max`) |
| `JARVIS_BUILD_SHA` (finnes fra før) | api og worker | bygg-/commit-feltet i registeret (formatsjekket, maks 64 tegn); usatt = `unknown`. Ingen ny bygg-variabel er innført |
| `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on` | KUN api | slår på eierruten `POST /owner/memory-data` (eksport, slettplan, bekreftet sletting). Alt annet (også `true`, `1`, `ON`) er AV = ruten finnes ikke (404, identisk med en ukjent sti) og Minne- og Personvern-senteret er uendret. Uavhengig av `JARVIS_CONTROL_CENTER_MEMORY`/`JARVIS_CONTROL_CENTER_PRIVACY`: ruten virker uten sentrene, men sentrene viser status og måling først når begge er på |

De fire første står i `SERVICE_ENV.api` og `SERVICE_ENV.worker`, og `JARVIS_CONTROL_CENTER_MEMORY_ERASURE` kun i `SERVICE_ENV.api` (`infra/local/service-env.mjs`), alle også i de genererte compose-blokkene (`node ops/security/generate-compose-env.mjs --write`); vakter: `apps/api/test/wph3-worker-registry-env.test.ts` og `apps/api/test/wph3-memory-data-env.test.ts`.
Flaggene krever **restart av api (og worker for registeret)**. Et ugyldig oppsett med flagget PÅ stopper oppstarten (fail closed; kun problemkodene i meldingen, aldri verdier).

## Worker-register (migrasjon 300)
**Hva:** hver prosess (rolle `api` og `worker`) skriver ett hjerteslag per intervall til `worker_registry` (én rad per prosess og eier-tenant): worker-id (samme id som `tasks.worker_id` for workeren), rolle, bygg, kontraktsversjon (1),
kapabiliteter (tom liste; HF5 JX1b utvider), status (`starting`/`running`/`stopping`), intervall, startet, sist sett og antall slag. `worker_measurements` har hjerteslag-bøtter (5 minutter) og tellere (per time).
Registeret er bygget for å utvides: rollen er et formatsjekket navn, ikke en enum. `heartbeat-sender.ts` og `watchdog-heartbeat.ts` (den EKSTERNE dead-man's switchen) er **uberørt** - registeret er en intern oversikt, ikke et varsel utenfra.

**Helse (avledet ved lesing, lagres aldri):** alder på siste hjerteslag mot prosessens EGET intervall: `ok` til 3 intervaller (90 s ved 30 s), `degradert` til 10 (5 min), `stale` til 120 (1 time), deretter `borte`; `stopped` = siste slag var en ryddig avslutning.
Rollens helse følger den **nyeste** instansen (en ny instans etter en omdistribuering erstatter den gamle uten falsk alarm); eldre, ikke-ok instanser listes kun som informasjon. En forventet rolle (`api`, `worker`) uten rad er **IKKE SETT** (advarsel), aldri «i orden».
Alle frister er injisert (tester bruker en kontrollert klokke), og fristene må være strengt økende, ellers kastes `WorkerRegistryInputError("deadlines")`.

**Tilgjengelighet i prosent (MÅLT):** andelen **fullførte** 5-minutters bøtter siste døgn (og siden rollens første hjerteslag) med minst ett hjerteslag. Før første fullførte bøtte står den som **IKKE målt** (aldri 100 %). Terskler: advarsel under 99 %, feil under 95 %.
**Begrensning (sagt rett ut):** det er et PROSESS-hjerteslag til databasen, ikke en ekstern sondering utenfra; et opphold kortere enn 5 minutter oppdages ikke, og en prosess som lever men ikke når databasen er ikke skilt fra en som er nede.

**Ledig diskplass (MÅLT):** hver prosess måler hvert 5. minutt `statfs` for de oppgitte stiene (frist 2 s per mål; feil gir en lukket kode `probe_failed`/`probe_timeout`, aldri meldingen eller stien). Visning: etikett, ledig/total, prosent, målingens alder.
Terskler: advarsel under 15 % ledig, feil under 5 %; en måling eldre enn 15 minutter er en advarsel (prosessen har sluttet å måle). **Merk:** uten en egen monteringssti måler prosessen containerens rotfilsystem (`root=/`) - ikke nødvendigvis NAS-volumene; sett `JARVIS_DISK_PROBE_PATHS`
til stiene som er montert i containeren (for eksempel backup-disken) for å måle dem.

**Tellere (MÅLT fra målingen begynte):** `secret_scan_redactions` (antall fjerninger utført av hemmelighetsskanneren; samme tekst kan skannes i flere lag, så det er antall fjerninger, ikke unike hemmeligheter) og `cloud_screen_withheld` (treff holdt tilbake av skyskjermen).
De telles i prosessene via ÉN observatør i `scanForSecrets` (`setSecretScanObserver`), i den strukturerte skanneren (revisjon, outbox og eksport: sammenslåtte søsken-spenn og verdier under hemmelige nøkkelnavn kaller `notifySecretScanRedactions`; rettet i M4, se «Flyttest») og i `cloudScreenedExecutor` (`setCloudScreenObserver`), og flushes av hjerteslaget per time. Prosesslokal teller: en krasj mister de siste sekundene.
En tenant uten et eneste hjerteslag har **ingen telling** (IKKE målt - en null uten måling er ikke «0»). Radar-karantene er fortsatt IKKE målt herfra.

**Visning (kun lesing; kun med flagget PÅ):**
- **Drift:** ny seksjon «Workere (hjerteslag)» (helse per rolle + eldre instanser), «Oppetid» får `availability:<rolle>` per rolle (MÅLT eller IKKE målt), «Kapasitet» får `disk:<rolle>:<etikett>` (erstatter «Ledig diskplass (NAS)»-elementet kun når en måling finnes).
- **Agenter:** `worker_heartbeat` (worker-rollens helse); «Bevis på at en worker lever» godtar også et ferskt hjerteslag, og ordlyden «det finnes ikke worker-hjerteslag» byttes ut.
- **Sikkerhet:** `secret_scan` og `cloud_screen` er MÅLT (metode og «siden» i teksten); `radar_quarantine` er fortsatt IKKE målt.
- Med flagget AV er alle tre sentrene **byte-identiske med main** (bevist av `apps/api/test/wph3-worker-registry-centers-db.test.ts`).

**Autorisasjon og isolasjon:** registeret skrives av prosessene selv (ingen rute, ingen eier-handling). Hver skriving og lesing er én transaksjon under tenantens RLS; sentrene leser kun identitetens egen tenant (eier-porten er uendret). Ingen persondata, ingen fritekst (formatsjekker), ingen stier.

### Hvorfor ORG_OWNED og ikke en «tenant-uavhengig plattformtabell» (avvik fra briefen - PROGRAM_CONFLICT-kandidat)
Briefen kalte registeret en tenant-uavhengig plattformtabell. Det lar seg ikke gjøre for en tabell **runtime skriver til**: PLATFORM-tabeller er utilgjengelige for `jarvis_app` (oppstartsvakten `guardTenantRuntimeFromPlatform` og skjemalinten feller det), og GLOBAL er skrivebeskyttet for runtime.
Derfor er begge tabellene `ORG_OWNED` (`tenant_id NOT NULL`, FORCE RLS, `jarvis.tenant_id`-policy med USING og WITH CHECK, ingen TRUNCATE/REFERENCES/TRIGGER), og hver prosess skriver en rad per eier-tenant (`ownerTenants`, normalt én). Hvis eieren vil ha et ekte plattformregister, krever det en skriveport som ikke er `jarvis_app` (egen beslutning).

## Minne-eksport og sletting (JARVIS-060): `POST /owner/memory-data`
**Hva:** én eierrute med tre handlinger mot eierens EGEN tenant: `export` (strukturert JSON), `erasure_plan` (slettplan = tørrkjøring) og `erase` (utfør, kun etter typet bekreftelse). Ruten er **ikke** en kontrollsenter-knapp, **ikke** et modellverktøy og går **ikke** gjennom ToolGateway (slettingen skal ikke lagre en kopi av innholdet i `tool_executions.before_state`, `docs/DATA_ERASURE.md` §7).
Minne- og Personvern-senteret viser kun at ruten er koblet inn (aldri «verifisert i drift») og hva som er MÅLT fra revisjonssporet. Kode: `apps/api/src/memory-data-routes.ts` (rute), `apps/api/src/memory-data.ts` (tjeneste), `modules/memory/src/export-json.ts` (eksportør), `modules/erasure/src/memory-data-plan.ts` (plankatalog og digest).

**Flagg:** `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on` (kun eksakt `on`; kun api; AV som standard). Uten flagget bygger `main.ts` hverken tjenesten eller ruten: 404 også for eierens gyldige grant, identisk med en ukjent sti, og begge sentrene er som på main (bevist med ekte prosesser i flyttesten, F7).

**Autorisasjon (rekkefølge, fail-closed):**
1. kropp og grant (`authedRequest`): identitetsfelt (`person_id`, `tenant_id`, `memory_space`, `request_id` ...) og ukjente felt avvises FØR grantet løses, kroppen er maks 4 KB; person, tenant og rom kommer ALDRI fra kroppen, kun fra det verifiserte grantet;
2. kun den suverene eieren (samme port som kontrollsentrene: eierens person i en av eierens tenanter): andre får 403 `owner_required` uansett kroppens form (ingen valideringsorakel), med `tool.denied`-revisjon (`tool_id = memory_data`, handlingen `export`, `erasure_plan`, `erase` eller `unknown`); uten konfigurert eier-port svarer ruten 403 (`owner_gate_not_configured`);
3. step-up for ALLE tre handlingene: signert enhetsgrant på kanal web, desktop, api eller mobile; tale og andre kanaler gir 403 `step_up_required`;
4. felt og typer: `scope` er `person` (egen person), `tenant` eller `memory_space` (med `space`); felt som hører til én handling avvises på de andre (`field_not_allowed_for_action`), og `space` avvises for andre omfang (`space_not_allowed`);
5. tjenesten.

**Handlinger og svar** (alle svar er `cache-control: no-store`, bærer faste koder og tellere, aldri stack eller intern melding):
| Handling | Felt (i tillegg til `grant_token`) | Svar |
|---|---|---|
| `export` | `scope`, `space` (kun `memory_space`), `include_health` (kun for helse-området) | 200 `{ok:true, data:<eksport>}`. Revisjonsraden `memory_data.exported` (kun tellere) skrives FØR dataene returneres; kan den ikke skrives, returneres ingenting (503 `audit_unavailable`). Én eksport om gangen per prosess (429 `export_in_progress`). Helse-området uten `include_health: true` gir 400 `include_health_required` |
| `erasure_plan` | `scope`, `space` | 200 plan: `writes: false`, `deleted` (tabell, antall, `content`/`derived`), `checked_empty`, `retained` (hva som beholdes og hvorfor, med dokumentreferanse), `derived_note_no`, `blockers`, `plan_digest`. Skriver ingenting |
| `erase` | `scope`, `space`, `idempotency_key` (8-80 tegn), `confirm: true`, `confirm_plan_digest` | uten gyldig bekreftelse 409 `confirmation_required` (med planen) eller `plan_changed` (dataene har endret seg siden planen); ellers sletter den og svarer 200 med kvittering (`status: completed`, `record_counts`, `rows_deleted`, `plan_digest`, `idempotent_replay`) |

Eksempel (plassholdere, ingen hemmeligheter; grantet hentes med samme signerte enhetsløp som appen bruker: enhetsutfordring og signatur mot `/session/authorize`):
```json
{ "grant_token": "<fra /session/authorize>", "action": "erasure_plan", "scope": "memory_space", "space": "guest" }
{ "grant_token": "<...>", "action": "erase", "scope": "memory_space", "space": "guest", "idempotency_key": "slett-guest-1", "confirm": true, "confirm_plan_digest": "<plan_digest fra planen>" }
```

**Feilsvar** (alltid `{error, reason?, request_id}` med `cache-control: no-store`; 409 `confirmation_required` og `plan_changed` bærer i tillegg `data: {plan, writes: false}`): 400 `malformed_request` med `reason` `action_not_allowed`, `scope`, `space`, `space_not_allowed`, `field_not_allowed_for_action`, `include_health`, `include_health_required`, `idempotency_key`, `confirm` eller `confirm_plan_digest`; 401 uten gyldig grant; 403 `owner_required`, `step_up_required` eller `policy_denied`; 404 med flagget AV; 409 `confirmation_required`, `plan_changed`, `idempotency_key_scope_mismatch` eller `request_in_progress`; 429 `export_in_progress`; 500 `erasure_failed` (slettingen feilet av en annen grunn enn policy; `memory_data.erase_failed` med `error_code: execution_failed` er skrevet best effort); 503 `audit_unavailable`.

**Typet bekreftelse:** en blind `confirm: true` er ikke nok. Klienten henter `erasure_plan`, viser det som slettes og beholdes, og sender `confirm: true` + `confirm_plan_digest` lik digesten fra planen. Tjenesten bygger en FERSK plan og sammenligner: endret data mellom plan og bekreftelse gir 409 `plan_changed`. Digesten er en SHA-256 over kanonisk JSON av omfang, tellinger per tabell og katalogversjonen (en endret beholdt-katalog gjør også en tidligere sett plan ugyldig).
**Idempotens:** `idempotency_key` gir en stabil, tenant-skopet kvitterings-id (`memdata-` + SHA-256 av `tenant|nøkkel`, i `erasure_requests`). Samme nøkkel igjen gir den lagrede kvitteringen uten ny sletting; samme nøkkel med annet omfang gir 409 `idempotency_key_scope_mismatch`; en samtidig lik forespørsel gir 409 `request_in_progress` (Postgres-advisory-lås).
**Revisjon (kun tellere og koder, aldri innhold):** `memory_data.erase_requested` (klasse D) skrives FØR slettingen (kan den ikke skrives, slettes ingenting: 503); `memory_data.erase_completed` eller `memory_data.erase_failed` etter (best effort: kvitteringen i `erasure_requests` er beviset). Eksporten: `memory_data.exported` (klasse A).
**Klasse D i deterministisk kode:** `ErasureService` håndhever den (Policy Gateway: kill switch, frys, suveren eier eller signert godkjenning). Aktiv kill switch gir 403 `policy_denied`, og SAMME nøkkel virker når bryteren er av (flyttest F5).

**Eksporten (`contract_version: 1`, `kind: jarvis.memory_export`):** seksjonene `memory_items`, `memory_versions`, `memory_episodes`, `memory_links`, `memory_item_entities`, `entities`, `relations`, `summaries`, `memory_profiles`, `decisions`, `commitments`, `deadlines`, `sources`, `erasure_tombstones` (og antall fingeravtrykk), med `tags` per rad (`person_id`, `tenant_id`, `memory_space`, `source_id`, `source_kind`, `session_id`, `task_id`), `totals`, `limits`, `excluded` (hva som IKKE er med, med årsak) og `notes`.
Hver rad går gjennom hemmelighetsskanneren FØR den legges i svaret (verdier redigeres, funn telles i `totals.redacted_values`, aldri vist). Tak: 2000 rader per seksjon (standard, høyst 10 000), 20 000 tegn per felt og 8 000 000 tegn totalt; en seksjon som kuttes står som `truncated: true` (aldri stille). Eksporten leses i minnet og returneres: ingen fil, ingen disk, ingen ekstern mottaker. Hver lesing er `READ ONLY` under tenantens RLS.
Helse-området krever `include_health: true` og leses alltid i en egen, isolert lesing; uten det står kun ANTALL helse-minner i `excluded`.

**Visning i sentrene (kun lesing, kun med sentrenes egne flagg; aldri innhold):** Minne-senteret har seksjonen `erasure` («Sletting og eksport») med `data_route` (ruten er koblet inn; `verified_in_operation: false`; med flagget AV står det rett ut at ruten ikke finnes som app-rute ennå), `export_activity` (antall eksporter og siste tidspunkt siste 30 døgn, MÅLT fra revisjonssporet `memory_data.exported`; eksport via backupplanen er IKKE målt) og `erase_activity` (forespurt, fullført, feilet og uten registrert utfall siste 30 døgn fra `memory_data.erase_*`; FEIL når noe feilet, ADVARSEL når en forespørsel står uten utfall). Personvern-senteret har `entry_point` (OK når ruten er koblet inn, ADVARSEL når den ikke er det). Kan revisjonssporet ikke leses, står elementene som IKKE målt, aldri som null.

**Slettplanen** (`modules/erasure/src/memory-data-plan.ts`): bygger på `ErasureService.previewErasure` (kun tellinger) og en fast katalog over det som beholdes og hvorfor: append-only bevis (`audit_events` m.fl.), slettekvitteringene, identitets- og tenantrader, kilde-pekere, oppgave- og verktøytilstand, eksterne spor, sikkerhetskopier (slettes ikke av ruten) og `crm_core`. Avledet data (vektorer, grafer, historikk, sammendrag) står som `derived`.

## Funn: person-omfanget dekker ikke alle minnetabeller (finnes fra før, rapportert, ikke endret)
Bekreftet mot en ekte sletting (`apps/api/test/wph3-memory-data-service-db.test.ts`): `ErasureService` i omfanget `person` sletter minner (`memory_items`) med versjoner, entitetskoblinger og embeddings, lenker (via kaskade), påstander, kontekst-, lokasjons-, helse-, syn-, familie- og situasjonsdata, og personens økter og meldinger. Det sletter **IKKE** `memory_episodes` (verbatim), vektortabellen `memory_vectors`, `summaries`, `memory_profiles`, `entities`, `relations`, `decisions`, `commitments` og `deadlines` (kun omfangene `memory_space` og `tenant` dekker dem).
Slettplanen sier det rett ut (katalogoppføringen `person_scope_memory_gaps` under «beholdes») i stedet for å love mer enn som utføres. **Forslag (eget WP, eierbeslutning, endrer slettesemantikk):** utvid `planPerson` så de ni tabellene dekkes der de har en personkolonne eller kan kobles til personens minner; til da er `memory_space` eller `tenant` den fullstendige slettingen.

## Flyttest (hele sammensetningen, BUILDER_COMMON §7)
`apps/api/test/wph3-flow-composition.test.ts` (23 tester, ~20 s testtid + oppstart) starter den **ekte** `main.ts` og `worker-main.ts` som egne prosesser (samme `node --experimental-transform-types`-kommando som i compose) mot ekte Postgres med en NOSUPERUSER-runtimerolle og H3-flaggene PÅ. Kun de EKSTERNE grensene er utenfor (ingen modelleverandør, ingen skytjeneste, ingen nettleser); alt annet er ekte: grant via enhetsutfordring og signatur, eier-port, step-up, Policy Gateway, `ErasureService`, eksportør, revisjon, worker-register og kontrollsentre.
Kjøring (starter sin egen database; krever OS-bruker uten root): `pnpm exec vitest run apps/api/test/wph3-flow-composition.test.ts`.
| Flyt | Hva som bevises fra ekte inngang til kontrollsenter-visning |
|---|---|
| F0 | begge prosessene starter uten oppstartsfeil (ingen `startup_failed`, ingen manifest-brudd), `/health` er 200, ruten finnes (401 uten grant) |
| F1 | hjerteslag fra api og worker (rolle, bygg-id, antall slag) når Drift-, Agent- og Sikkerhet-senteret; tilgjengelighet står som IKKE målt før en fullført bøtte; ledig disk er målt uten sti |
| F2 | eksport: eier -> JSON (struktur, proveniens-merker, kun egen tenant, ingen hemmeligheter) -> revisjon -> Minne-senteret MÅLER eksporten; skannerens fjerninger i api-prosessen når Sikkerhet-senteret via worker-registeret |
| F3 | slettplan (ingenting endres) -> 409 uten typet bekreftelse (blind `confirm`, feil digest) -> bekreftet sletting (området borte, resten urørt, kvittering og revisjon) -> gjentakelse gir lagret kvittering -> Minne- og Personvern-senteret viser utfallet |
| F4 | feil identitet og feil tenant nektes (annen person, annen tenants person, eier i en tenant som ikke er eierens, talekanal, ingen grant, identitetsfelt i kroppen) og INGENTING endres (data, kvitteringer, sletterevisjon); `tool.denied`-revisjon per handling |
| F5 | kill switch via den ekte eierruten (`/executive/mutate`) stopper slettingen (`policy_denied`), og samme nøkkel virker når bryteren er av; Minne-senteret måler den feilede forespørselen (FEIL) |
| F9 | N6 (grensende H2-flyt): Autoritet-senterets egen «Tilbakekall autonomi»-knapp -> `/executive/mutate` -> sletting og revisjon i samme transaksjon -> senteret uten bindingen; feil person og talekanal nektes og bindingene står |
| F6 | worker-livssyklus: kontrollert stopp (SIGTERM -> `stopped`), ny instans (rollen i orden), hard drap (SIGKILL -> degradert/stale) |
| F7 | flagg AV (`JARVIS_CONTROL_CENTER_MEMORY_ERASURE=true` er IKKE `on`): ruten er 404 og identisk med en ukjent sti, Minne- og Personvern-senteret er uten H3-elementene, og ALLE sentre har ellers nøyaktig samme seksjoner og elementer som med flagget PÅ |
| F8 | ingen seedet hemmelighet, minneinnhold eller grant i noen prosess-logg |
**Funn fra flyten (rettet i M4):** (1) skannertelleren så kun enkeltstrenger: den strukturerte skanneren slår sammen søsken-spenn og navngitte nøkler uten å gå via `applySecretSpans`, så en eksport som redigerte hemmeligheter ga telling 0 i Sikkerhet-senteret (`notifySecretScanRedactions` kalles nå fra den strukturerte skanneren); (2) kryssvaktene `secret-sink-baseline.json` (worker-registeret er klassifisert `safe`) og JX-matrisen (JX6-10 er PARTIAL).
**Det flyttesten IKKE beviser:** modelleverandører, Telegram/tale og nettflate; at embedded Postgres oppfører seg som NAS-ens (versjon, volum, tilkoblingspool); omstart og omdistribuering på Docker; ekte nettverk og TLS; at tilgjengelighetsprosenten blir rimelig over tid (kun «IKKE målt» sees i en kort kjøring); at disk-målingene gjelder NAS-volumene. Dette er NOT VERIFIED til eieren har kjørt NAS-stegene under.

## Rulle tilbake
- **Slå av registeret:** fjern `JARVIS_WORKER_REGISTRY` (eller sett den til noe annet enn `on`) og restart api og worker. Da skjer ingenting mer (ingen timer, ingen skriving), og sentrene er identiske med main. Tabellene står urørt (tomme/foreldede; registeret rydder ikke når det er av).
- **Slå av eksport/sletting:** fjern `JARVIS_CONTROL_CENTER_MEMORY_ERASURE` (eller sett den til noe annet enn `on`) og restart api: ruten er borte (404) og sentrene er som på main. En allerede utført sletting kan IKKE angres herfra (gjenopprett fra sikkerhetskopi); kvitteringene (`erasure_requests`) og revisjonsradene (`memory_data.*`) står igjen som bevis.
- **Migrasjon 300/301** er forover-only (migratoren har ingen ned-migrasjoner). Å rulle koden tilbake lar tabellene stå uten skade; trigger 301 (uforanderlig proveniens) rulles tilbake med `DROP TRIGGER <tabell>_prov_immutable ON <tabell>` og `DROP FUNCTION governance_provenance_columns_immutable()` (ingen data berøres; ingen kode trenger det).

## NAS-verifisering (NOT VERIFIED - kjøres av eieren på NAS-en; ingenting under er kjørt)
1. Kjør migrasjonene (`migrate`-tjenesten): kontroller at `worker_registry` og `worker_measurements` finnes (`\d worker_registry` som admin) og at proveniens-triggeren fra 301 finnes på `decision_log` (`\d decision_log`). **Forventet:** begge registertabellene med RLS aktivert og tvunget.
2. Sett i `.env`: `JARVIS_WORKER_REGISTRY=on`, `JARVIS_CONTROL_CENTER_OPERATIONS=on`, `JARVIS_CONTROL_CENTER_AGENT=on`, `JARVIS_CONTROL_CENTER_SECURITY=on`, og `JARVIS_DISK_PROBE_PATHS=root=/` (eller stiene du har montert). Start `api` og `worker` på nytt.
3. Sjekk loggen: begge prosessene skal skrive `worker_registry_started` (rolle `api` og `worker`). **Forventet:** ingen `worker_registry_beat_failed`.
4. Åpne Drift-senteret: «Workere (hjerteslag)» skal vise `api` og `worker` som i orden innen ett minutt. **Forventet:** begge OK; «Tilgjengelighet» står som IKKE målt de første 5-10 minuttene og viser så en prosent.
5. Stopp worker (`docker compose stop worker`): innen ca. 5 minutter skal rollen `worker` være degradert/stale (eller `stopped` hvis stopp-slaget rakk frem); start den igjen og kontroller at den går tilbake til i orden.
6. Kontroller «Kapasitet»: ledig diskplass for hver oppgitt etikett med alder under 15 minutter.
7. Sikkerhet-senteret: etter litt bruk skal `secret_scan` og `cloud_screen` vise et tall «målt siden …».
8. Slå flagget AV igjen og restart: sentrene skal være som før (IKKE målt-elementene tilbake).
9. **Eksport og sletting (KUN mot en TEST-tenant eller et syntetisk minneområde som `guest`, aldri produksjonsdata):** sett `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on` (og `JARVIS_CONTROL_CENTER_MEMORY=on`, `JARVIS_CONTROL_CENTER_PRIVACY=on` for å se målingene), restart api. Seed noen syntetiske minner i området.
10. Kall `POST /owner/memory-data` uten grant: **forventet** 401. Med eierens signerte grant: `export` av det lille området gir 200 med `contract_version: 1` og `totals.rows` lik det du seedet; Minne-senteret viser `export_activity` med 1 eksport (målt fra revisjonssporet).
11. `erasure_plan` for området: les det som slettes og beholdes; noter `plan_digest`. `erase` uten bekreftelse: **forventet** 409 `confirmation_required`; med `confirm: true` og digesten: 200 og området er tomt; samme nøkkel igjen: `idempotent_replay: true`.
12. Prøv fra talekanalen eller med en annen person: **forventet** 403 (`step_up_required` / `owner_required`), og ingenting slettes. Sjekk `audit_events` (`type LIKE 'memory_data.%'`) og `erasure_requests`.
13. Slå flagget AV og restart: ruten skal være 404 igjen.
**Hva som kun kan verifiseres på NAS:** at hjerteslagene overlever en ekte omstart/omdistribuering, at `docker stop` rekker det siste `stopping`-slaget (best effort), at disk-målingene gjelder de stiene du mener, og at tilgjengelighetsprosenten er rimelig over tid.

## Det som IKKE er koblet (med begrunnelse)
- **P2g kontekstavledning** forblir **BUILT_UNWIRED** (bygget, testet hermetisk, ikke koblet inn i noen prosess): ingen kobling er bestilt i H3, og den ville krevd en egen beslutning om hva avledet kontekst får lov til å påvirke.
- **Nettflate/UI for eksport og sletting:** DEFERRED (utenfor omfang). Ruten brukes via API/skript med eierens signerte grant; kontrollsentrene viser kun status og måling.
- **Sletting via signert godkjenning (v2) i stedet for suveren eier:** DEFERRED. Ruten sender aldri en godkjenning; eierens suverene modus (klasse D uten kunstig sperre for eier) er uendret.
- **Omfangene `knowledge_source`, `knowledge_document` og `conversation`:** finnes i `ErasureService` men tilbys IKKE av ruten (DEFERRED). Kunnskapsdokumenter, samtaler (økter og meldinger), vektorer og `audit_events` er ikke med i eksporten (står i `excluded` med årsak).
- **`task_id` på minnet:** PARTIAL. Minnet har ingen `task_id`-kolonne (CLAUDE.md regel 4), så `tags.task_id` er alltid `null` og `tags.session_id` utledes kun fra kildereferansen; det står også i `notes` i eksporten. Krever en migrasjon og en skrivevei (eget WP).
- **Person-omfanget i sletting** dekker ikke ni minnetabeller (se «Funn» over): PARTIAL, forslag til eget WP.
- **Samtidighet:** advisory-låsen (`request_in_progress`) og enkelt-eksporten (`export_in_progress`) gjelder per database og per prosess; flere api-prosesser mot samme database kan eksportere samtidig (kun last, ikke korrekthet).
- **Eksport via backupplanen** (`MemoryExporter`, Markdown) er uendret og fortsatt IKKE målt. Radar-karantene-telleren er IKKE målt. Tilgjengelighet i prosent er et prosess-hjerteslag, ikke en ekstern sondering.
- **JX6-10 (selvtilstand à jour innen ett minutt):** PARTIAL: worker-registeret leses av kontrollsentrene, men selvmodellens `get_self_diagnosis` leser det ikke ennå og `self_state_refresh` finnes ikke (HF5 JX1b).
