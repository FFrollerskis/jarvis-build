# WP-H3 Minnesenter, worker-register og målinger (HF1-rest, UA-11 del 4) - slik bruker og verifiserer du det

**Formål:** lukke det H2-gjennomgangen og HF1-restene lot stå åpne: (1) funn **N2-N6** og **INFO a-e** fra H2-gjennomgangen, (2) **eksport og sletting av minne** fra Minne-senteret (JARVIS-060; bak eget flagg), (3) **ÉN felles worker-register**
(hjerteslag per prosess) i stedet for «det finnes ingen worker-hjerteslag», og (4) **måling av de permanent ukjente** (tilgjengelighet i prosent, ledig diskplass, tellere for hemmelighetsskanneren og skyskjermen) slik at de står som **MÅLT**
(metode og alder) eller eksplisitt **IKKE MÅLT** - aldri «i orden» uten en kilde.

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
| Minne-eksport/slett-rute (`POST /owner/memory-data`) | se «Minne-eksport og sletting» | bygges i neste milepæl |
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

De fire står i `SERVICE_ENV.api` og `SERVICE_ENV.worker` (`infra/local/service-env.mjs`) og i de genererte compose-blokkene (`node ops/security/generate-compose-env.mjs --write`); vakt: `apps/api/test/wph3-worker-registry-env.test.ts`.
Flaggene krever **restart av api og worker**. Et ugyldig oppsett med flagget PÅ stopper oppstarten (fail closed; kun problemkodene i meldingen, aldri verdier).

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
De telles i prosessene via ÉN observatør i `scanForSecrets` (`setSecretScanObserver`) og i `cloudScreenedExecutor` (`setCloudScreenObserver`), og flushes av hjerteslaget per time. Prosesslokal teller: en krasj mister de siste sekundene.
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

## Rulle tilbake
- **Slå av:** fjern `JARVIS_WORKER_REGISTRY` (eller sett den til noe annet enn `on`) og restart api og worker. Da skjer ingenting mer (ingen timer, ingen skriving), og sentrene er identiske med main. Tabellene står urørt (tomme/foreldede; registeret rydder ikke når det er av).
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
**Hva som kun kan verifiseres på NAS:** at hjerteslagene overlever en ekte omstart/omdistribuering, at `docker stop` rekker det siste `stopping`-slaget (best effort), at disk-målingene gjelder de stiene du mener, og at tilgjengelighetsprosenten er rimelig over tid.

## Det som IKKE er koblet (med begrunnelse)
- **P2g kontekstavledning** forblir **BUILT_UNWIRED** (bygget, testet hermetisk, ikke koblet inn i noen prosess): ingen kobling er bestilt i H3, og den ville krevd en egen beslutning om hva avledet kontekst får lov til å påvirke.
