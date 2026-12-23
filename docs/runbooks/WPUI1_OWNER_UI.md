# WP-UI1 (økt UI1a): eier-flaten og flaten «Situasjoner» (runbook)

**Status: `DORMANT` og `NOT VERIFIED`.** Flaten er AV som standard (`JARVIS_OWNER_UI` slår KUN på ved den eksakte verdien `on`, og først etter `JARVIS_STEPUP_CHANNEL_BINDING=enforce`); med flaggene AV er `GET /owner` og `POST /owner/surfaces` byte-identiske med en ukjent rute (404). Alt er bevist i byggemiljøet (embedded Postgres, fake-DOM og en ekte Chromium lokalt), ingenting er kjørt på eierens NAS eller mot eierens enheter.
Ordforråd (kun disse brukes): `WIRED`, `DORMANT`, `BUILT_UNWIRED`, `PARTIAL`, `DEFERRED`, `BLOCKED_EXTERNAL`, `NOT_BUILT`, `NOT VERIFIED`. Migrasjon: **ingen**. Ny avhengighet: **ingen**. `CORE_DEPENDENCY_DECISION_REQUIRED=false` (ingen leverandør; flaten er en klient mot Jarvis' egne ruter, D-64 uberørt).

## 1. Hva er bygget (`DORMANT`)

| Del | Hva | Hvor |
|---|---|---|
| Kontrakt | Flatekatalogens typer (`OwnerSurface`, `OwnerSurfaceAction`, felt, seksjoner), den LUKKEDE endepunkt-allowlisten `OWNER_UI_ENDPOINTS`, kontraktsversjon. Regel: legg til felt, aldri fjern eller omdøp. | `apps/api/src/owner-ui/contract.ts` |
| Flagg | `parseOwnerUiFlags` (fail-closed: eksakt `on`; flateliste uten `*`/`all`; ukjente id-er ignoreres og meldes avkortet) | `apps/api/src/owner-ui/flags.ts` |
| Flate | `situations` bygges AVLEDET fra rutetabellen (`ROUTES` i `situation-signal-routes.ts`) og verktøydefinisjonene (klasse, angrebarhet, tillit); kun norsk presentasjon er skrevet for hånd | `apps/api/src/owner-ui/surfaces/situations.ts` |
| Katalog | bygges én gang ved oppstart; `lockdown` leses per forespørsel fra den durable kill switchen (fail-closed: uleselig eller ikke koblet = `true`) | `apps/api/src/owner-ui/catalog.ts`, `routes.ts` |
| Wiring | `createOwnerUiWiring` kalles ÉN gang fra `main.ts` med `stepUpGate.env` (aldri rått prosessmiljø) | `apps/api/src/owner-ui/wiring.ts` |
| Ruter | `GET /owner` (siden, nonce-CSP som de andre sidene) og `POST /owner/surfaces` (katalogen: grant, EIER-port, ingen step-up, `cache-control: no-store`) | `apps/api/src/server.ts` |
| Side | `apps/web/owner.html`: ren klient, generisk renderer for skjema/tabell/detalj fra katalogen, ingen egen liste over domener, handlinger, klasser eller step-up | `apps/web/owner.html` |

Flaten har INGEN egen skrivevei: hver knapp kaller en eksisterende rute som selv håndhever grant, eier-port, step-up, validering, typet bekreftelse og revisjon. Siden sender aldri identitetsfelt, bygger aldri godkjenningsobjekter og kaller aldri en rute som ikke står BÅDE i katalogen og i den lukkede allowlisten.

## 2. Forutsetninger og rekkefølge (bindende)

Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØR `JARVIS_OWNER_UI=on`: begge flaggene (`JARVIS_OWNER_UI` og `JARVIS_OWNER_UI_SURFACES`) er bundet til step-up-kanalbindingen (gruppen `owner_ui`, `docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md` §3). Uten `enforce` har de INGEN effekt: flaten finnes ikke, og årsaken `stepup_binding_not_enforced` vises i `/infra/status`, Telegram-`/status` og oppstartsloggen. Det gamle forbeholdet om at step-up-kanalen var påstått av klienten er lukket av WP-S1, men `enforce` er `DORMANT` og `NOT VERIFIED` på NAS-en (rekkefølge og aksepttest i WPS1-runbooken §7).

Flaten `situations` krever i tillegg at situasjonsrutene er montert (`JARVIS_SITUATION_SIGNALS=on`, `docs/runbooks/WPG4_SITUATION_BRIDGES.md`). Står `situations` i listen men domenet er av, meldes den som `inactive` (`domain_disabled`) uten handlinger. Tilbakemelding og læring (`Læring`) finnes kun med `JARVIS_SITUATION_FEEDBACK=on`.

**Rom (viktig):** et abonnement hører til ETT memory space, og kilden avgjør hvilket (`home_assistant` og `vision`: `home`; `health`: `health`; `incident`: `business`). Siden har en rom-velger og holder ett grant per rom i minnet (aldri på disk). Et grant for et annet rom enn `personal` krever en rad i `memory_spaces` for eierens tenant: standard-seed lager kun `personal`, og ingen kode i dag oppretter de andre. Mangler raden, viser siden «rommet finnes ikke for denne eieren» (`unknown_memory_space`). Å opprette radene er en eier-handling utenfor UI1a (`PARTIAL`; se §8).

## 3. Rute til flate (UI1a: `situations`)

Klasse, step-up og angrebarhet er AVLEDET (aldri kopiert) og låst av tester: klasse og angrebarhet fra verktøydefinisjonene, step-up = rutens egen `owner_write`. Kill switch-klassen er registerets (`config/security/kill-switch-routes.json`). Alle rutene ligger under `/situations/signals/` og er `POST`.

| Rute | Seksjon | Type | Klasse | Step-up | Bekreftelse før trykk | Angres | Kill switch |
|---|---|---|---|---|---|---|---|
| `status` | Status | les | A | nei | ingen | (lesing) | `read` |
| `subscriptions/list` | Abonnementer | les | A | nei | ingen | (lesing) | `read` |
| `log` | Signallogg | les (kildetekst vises som ubetrodd) | A | nei | ingen | (lesing) | `read` |
| `assessments` | Vurdering | les (modelltekst UBETRODD) | A | nei | ingen | (lesing) | `read` |
| `simulate` | Simulering | les | A | nei | ingen | (lesing) | `read` |
| `subscriptions/subscribe` | Abonnementer | skriv | C | ja | dialog med merker | `subscriptions/remove` | `config` |
| `subscriptions/set-enabled` | Abonnementer | skriv | C | ja | dialog med merker | samme rute med motsatt verdi | `config` |
| `subscriptions/remove` | Abonnementer | skriv, destruktiv | C | ja | TYPET (abonnements-id) | `subscriptions/subscribe` med samme kilde, type og filter | `stop` |
| `quiet-bypass` | Stilletid-unntak | skriv | C | ja | dialog med merker | samme rute med motsatt verdi | `config` |
| `rule-tuning` | Læring (kun med tilbakemelding på) | les | A | nei | ingen | (lesing) | `read` |
| `feedback` | Læring (kun med tilbakemelding på) | skriv | B | ja | dialog med merker | `rule-tuning/reset`; ny tilbakemelding gjelder | `config` |
| `rule-tuning/reset` | Læring (kun med tilbakemelding på) | skriv, destruktiv | C | ja | TYPET (regelnøkkel) | ny tilbakemelding kan justere regelen igjen | `config` |

Dialogen viser FØR trykk: klasse, «krever signert enhet», «kan angres» eller «kan ikke angres» (med hvordan), og en oppsummering av nøyaktig det som sendes. ALLE skrivinger har dialog (strengere enn ett trykk for reversible B-handlinger; `PROGRAM_CONFLICT_KANDIDAT` mot regel 2 og 8 er meldt til lead). Typet bekreftelse sammenlignes mot verdien serveren selv krever (`confirm_subscription_id_required` i 409-svaret er sannheten), aldri mot noe siden har funnet på.

## 4. Aktivering (rekkefølge)

1. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØRST, og kontroller `/infra/status` (`stepup_binding.enforced` er `true`, ingen blokkerte flagg) før du går videre; deretter `JARVIS_OWNER_UI=on` (flaten finnes ikke uten flateliste).
2. Sett `JARVIS_SITUATION_SIGNALS=on` (og eventuelt `JARVIS_SITUATION_FEEDBACK=on`) etter WPG4-runbooken.
3. Sett `JARVIS_OWNER_UI_SURFACES=situations`. Tom liste = siden viser «ingen flater aktivert». En ukjent id (skrivefeil, `*`, `all`) ignoreres og meldes i oppstartsloggen (`unknown_surface_ids`).
4. Start api-prosessen på nytt. Oppstartsloggen har linjen `owner_ui` med flatene og eventuelle `inactive`/`build_failed`.
5. Rull inn nettleseren som en `web_browser`-enhet: `enroll-ticket --kind web_browser` (se WPS1-runbooken §5), åpne `/owner?enroll=<billett>` (billetten fjernes fra adressen FØR innrullingen sendes) og følg meldingene. Siden bruker samme enhetsnøkkel (IndexedDB, ikke-eksporterbar) og samme `/session/authorize` som `/control`.

## 5. Rollback

Fjern `JARVIS_OWNER_UI` (eller sett `off`) og start på nytt: siden og katalogruten finnes ikke lenger (404). Fjern kun `JARVIS_OWNER_UI_SURFACES` for «ingen flater aktivert». Ingenting i databasen endres av flaten selv; abonnement og innstillinger som er endret via flaten angres med de samme handlingene (kolonnen «Angres» i §3). Ingen migrasjon, ingen data å rydde.

## 6. Kill switch og nødbrems

Katalogen bærer `lockdown` (kill switch på ELLER ikke lesbar). Under lockdown viser siden et banner med lenke til `/control`, og ALLE skrivinger krever typet bekreftelse med teksten «kill switch er aktiv; denne handlingen stoppes ikke av den». Det samme gjelder når et svar bærer `kill_switch: "active"|"unreadable"` eller en avvisning har `kill_switch_active`. Alle skrivingene i `situations` endrer kun Jarvis' egen konfigurasjon/tilstand (databasen); ingen har effekt utenfor Jarvis eller starter en kø-jobb, så ingen er merket `DEFERRED` av kill switch-regelen. Tabellen (rute til stoppet / ikke stoppet / bevisst unntak med kilde) står i §7 og er målt med kill switch PÅ i `apps/api/test/ui1a-owner-ui-killswitch.test.ts`.

## 7. Kill switch-tabellen (målt)

Målt med kill switch PÅ og med kill switch som ikke kan leses (`apps/api/test/ui1a-owner-ui-killswitch.test.ts`, mot den ekte serveren og embedded Postgres; tabellen skrives til testens konsoll). Hver rute får en gyldig kropp mot en ekte rad (abonnementet opprettes før bremsen slås på), og testen låser at svaret verken er `503` eller `effect_blocked`. Statuskoden er ruten sitt EGET svar på den syntetiske kroppen (`simulate` gir `404` og `feedback` gir `400` fordi situasjonen `sit-ukjent` ikke finnes), aldri en brems.

| Rute (alle `POST`) | Kill switch-klasse (register) | Kill switch PÅ | Kill switch uleselig |
|---|---|---|---|
| `/owner/surfaces` (katalogen) | `read` | ikke stoppet; `lockdown: true` i svaret | ikke stoppet; `lockdown: true` (fail closed) |
| `/situations/signals/subscriptions/list`, `status`, `log`, `assessments`, `simulate`, `rule-tuning` | `read` | ikke stoppet, ingen markør | ikke stoppet, ingen markør |
| `/situations/signals/subscriptions/subscribe`, `set-enabled`, `quiet-bypass`, `feedback`, `rule-tuning/reset` | `config` | ikke stoppet; svaret bærer `kill_switch: "active"` | ikke stoppet; `kill_switch: "unreadable"` |
| `/situations/signals/subscriptions/remove` | `stop` | ikke stoppet (virker alltid), ingen markør | ikke stoppet, ingen markør |

**Bevisste unntak: ingen.** Alle rutene endrer kun Jarvis' egen konfigurasjon/tilstand i databasen, så ingen er `DEFERRED` etter regel 3c (skrivinger med effekt utenfor Jarvis). Det er derfor siden gjør det motsatte av å stole på bremsen: `lockdown` (kill switch på ELLER uleselig, `lockdown !== false` i siden) gir et banner og typet bekreftelse for HVER skriving (§6), og markøren settes kun for eieren (en annen person får `403 owner_required` uten markør, så bremsetilstanden lekker ikke).

## 8. `DEFERRED` / `PARTIAL` / `NOT VERIFIED`

- `DEFERRED` (UI1b og senere, ikke i UI1a): flatene for øvrige domener (MC11, EV22, EX8, JX2a og resten av del C), lenke INN til `/owner` fra HUD og `/control`, preview-/readback-visning for klasse D (det finnes ingen klasse D-handling i `situations`).
- `PARTIAL`: rom utenom `personal` krever `memory_spaces`-rader som ingen kode oppretter i dag (§2). Situasjonsrutene tar ingen `idempotency_key`; mekanismen (ny nøkkel per eierhandling, aldri gjenbrukt, aldri automatisk nytt forsøk) er bygget i siden og testet mot en syntetisk katalog.
- Rutedekning (L11) er bygget og kjører i vaktsuiten (§10); `DEFERRED` er 86 oppføringer (85 ruter og én rutefamilie) som UI1b-UI1h og MC11 tar ned, tre av dem (`/brief`, `/tasks/submit`, `/finance/actions`) uten eier-økt (`UNASSIGNED`, se rapporten).
- `NOT VERIFIED`: alt mot en ekte NAS, en ekte enhet og en ekte brukers nettleser; real-Chromium-testen kjører lokalt i byggemiljøet (ikke i CI uten Chromium); innrulling av en `web_browser`-enhet med en ekte billett; at `enforce` er rullet ut etter WPS1-runbooken; at situasjonskildene (HA, kamera, helse, hendelser) leverer ekte data.
- Sikkerhetsmodell: siden bærer grantet kun i minnet (aldri `localStorage`/`sessionStorage`), fornyer det ved utløp, og viser `step_up_required` med innrullingsveiledning i stedet for å prøve en annen vei. Alt tekstinnhold fra svar settes med `textContent`, avkortes, og merkes «ubetrodd» der svaret sier det; ingenting tolkes som HTML, lenke eller instruks.

## 9. Tester og bevis

Alt kjøres som OS-bruker `postgres` (embedded Postgres nekter å starte som root): `pnpm exec vitest run --maxWorkers=2 <filer>`. Tall fra byggeøkten (ikke kjørt på NAS-en):

| Fil | Tester | Hva den låser |
|---|---|---|
| `apps/api/test/ui1a-owner-ui-flags.test.ts` | 10 | `on` er eneste PÅ-verdi, flateliste uten jokertegn, ukjente id-er meldt avkortet, ren parser (leser aldri prosessmiljøet) |
| `apps/api/test/ui1a-owner-ui-wiring.test.ts` | 21 | flagg AV gir ingenting, `invalid_flag`, `domain_disabled`/`catalog_build_failed`, bygger-vaktene (rute uten presentasjon, nøkkel uten felt, felt uten nøkkel, avkortet byggefeil), tabellen for bekreftelsesnivå (inkl. klasse D), binding `owner_ui`, ETT kall i `main.ts` med `stepUpGate.env` |
| `apps/api/test/ui1a-owner-ui-catalog.test.ts` | 22 | katalogruten mot ekte server og database: eier-port (ikke-eier, delegat, annen tenant, med `tool.denied`), `no-store`, 404-paritet med flagg AV, «katalog = ruter» for hver flaggkombinasjon, avledning av klasse/step-up/angrebarhet/tillit, ingen uhåndtert feil bak et avslag |
| `apps/api/test/ui1a-owner-ui-killswitch.test.ts` | 7 | tabellen i §7 (målt), `lockdown` fail closed, katalogen lesbar under nødbrems |
| `apps/api/test/ui1a-owner-ui-source.test.ts` | 20 | siden: ingen `innerHTML`/`eval`/ekstern ressurs, nøyaktig tre `fetch`, den lukkede allowlisten er lik serverens, samme hemmelighetsvask og enhetsbevis som `/control`, nonce-CSP over ekte HTTP |
| `apps/api/test/ui1a-owner-ui-page.test.ts` | 110 | siden i fake-DOM: innlogging og kropper, dialog for ALL skriving, skrevet bekreftelse (destruktivt, klasse D, kill switch), en ny idempotensnøkkel per handling og aldri nytt forsøk, «utfall ukjent», katalogen som kontrakt (fail closed), innrulleringskappløpet, motstridende innhold (XSS, retningstegn, token-lignende tekst) |
| `apps/api/test/ui1a-owner-ui-flow.test.ts` | 11 | den EKTE siden mot den EKTE serveren og embedded Postgres (grant, eier, step-up, revisjon, tenant-isolasjon) |
| `modules/system/test/flows/control/ui-04.flow.test.ts` | 10 | samme flyt i EKTE Chromium (SYS1a-harnessen): innrulling med billett fra adressen, abonnement, av/på, fjerning med skrevet id, feil enhet, flagg AV; hoppes over uten Chromium-binær (`JARVIS_TEST_CHROMIUM_PATH`), og kjører da `10 skipped`, ikke grønt |
| `modules/system/test/guard/owner-ui-route-coverage.guard.test.ts` | 15 | rutedekningen (§10) med negative kontroller |
| `packages/contracts/test/stepup-binding.test.ts` | 33 | gruppen `owner_ui` i step-up-bindingen |

Mutasjonskjøring (`/tmp/lead/scratch/mutpg.py`, én mutant om gangen mot disse filene): 73 mutanter over flagg, wiring, katalog, katalogrute, `server.ts`/`main.ts`, flatebygger, bekreftelsesnivå, binding, kill switch-register, siden og rutedekningsvakten. Første kjøring drepte 67; de seks som overlevde var ekte hull i testene (ekstra kroppsfelt på katalogruten, manglende retur etter avvist grant, handling som hevder `idempotency_key`, klasse D uten skrevet bekreftelse, ukjent bekreftelsesnivå og ukjent tillit i siden) og fikk hver en test; omkjøringen av de seks drepte alle. Totalt 73 av 73 drept etter forbedringene; ingen mutant er stående som «likeverdig».

Programindeksen: ny komponent `ua.owner-ui` og nytt fingeravtrykk for `core.contracts` (`fingerprint --write`, aldri `--bump`: versjonen står uendret); `program-index.ts report` gir `Funn: 0 ... Dom: OK`.

## 10. Rutedekning (L11)

`config/owner-ui/route-coverage.json` klassifiserer HVER rute i `server.ts` og i de delegerte rutemodulene (vision, situasjonssignaler, OIDC, verktøy-ledger, personlig og minnedata): `owner_ui` (en flate kaller den; flate-id står i raden), `client` (en eksisterende klientside kaller den; filene står som bevis), `webhook`, `edge_agent` (enhetsagent), `idp` (innlogging via ekstern identitetsleverandør), `dev` (helse-, drifts- og demoruter) eller `deferred` (ingen flate ennå; økt-id `UI1b`-`UI1h`, `MC<n>` eller `UNASSIGNED`, og en begrunnelse). Én rad per `METHOD /sti`, pluss rutefamilier som ikke kan listes (`/personal/dav/`).

Vakten `owner-ui-route-coverage.guard.test.ts` (kjører i guard-suiten og bruker harnessens `extractRouteLiterals`) feller (a) en ny rute uten rad, (b) en rad uten rute, (c) et økt `deferred`-tall (og et LAVERE tall til pinnen `DEFERRED_MAX` er senket i samme commit), (d) en `owner_ui`-rad som ikke står i `OWNER_UI_ENDPOINTS` (og motsatt: en kontraktrute som ikke er `owner_ui`), samt en `client`-rad uten bevis (filen finnes ikke eller kaller ikke stien), en ukjent delegert håndterer og et nytt prefiks uten dekning. Hver regel har en negativ kontroll mot en bevisst brutt kopi.

Slik legger en flate-økt til sin flate: legg rutene i `OWNER_UI_ENDPOINTS` (kontrakten) og i `ENDPOINT_ALLOWLIST` i siden, flytt radene fra `deferred` til `owner_ui` (med `surface`, uten `session` og `reason`), og SENK `DEFERRED_MAX` i vakten med nøyaktig det antallet; `owner.html`, `contract.ts` og dekningsfilen er kun-tillegg mellom øktene.

Tall ved UI1a: 141 ruter og 1 rutefamilie. Før UI1a fantes ingen dekningsfil (0 av 141 klassifisert). Nå: `owner_ui` 14 (de 12 situasjonsrutene, siden `GET /owner` og katalogen), `client` 23, `webhook` 9, `edge_agent` 3, `idp` 2, `dev` 5 og `deferred` 86 (85 ruter og familien): UI1b 12, UI1c 4, UI1d 2, UI1e 7, UI1f 26, UI1g 1, UI1h 23, MC11 8 og `UNASSIGNED` 3 (`/brief`, `/tasks/submit`, `/finance/actions`: ingen økt eier dem ennå).
