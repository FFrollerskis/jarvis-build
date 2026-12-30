# WP-UI1 (øktene UI1a og UI1b): eier-flaten med «Situasjoner», «Syn» og «Uavklarte utførelser» (runbook)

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

**Rom (AKTIVERINGSVILKÅR, eier-handling):** et abonnement hører til ETT memory space, og kilden avgjør hvilket (`home_assistant` og `vision`: `home`; `health`: `health`; `incident`: `business`). Siden har en rom-velger og holder ett grant per rom i minnet (aldri på disk). Flaten `situations` velger `home` som standard, og et grant for et annet rom enn `personal` krever en rad i `memory_spaces` for eierens tenant: standard-seed lager `personal` og `business`, men ingen kode oppretter `home` eller `health`. Uten raden for `home` avviser `/session/authorize` rommet (`unknown_memory_space`), og flaten kan verken lese eller skrive der (den viser «Rommet finnes ikke for denne eieren ennå»). Raden(e) opprettes av eieren/driften FØR flaten tas i bruk (§4 trinn 5; `PARTIAL`, se §8).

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

Dialogen viser FØR trykk: klasse, «krever signert enhet», «kan angres» eller «kan ikke angres» (med hvordan), og en oppsummering av nøyaktig det som sendes. «Avbryt» er dialogens standardknapp: Enter avbryter, og bekreftelse krever et aktivt valg (med vilje). ALLE skrivinger har dialog (strengere enn ett trykk for reversible B-handlinger; `PROGRAM_CONFLICT_KANDIDAT` mot regel 2 og 8 er meldt til lead). Typet bekreftelse sammenlignes mot verdien serveren selv krever (`confirm_subscription_id_required` i 409-svaret er sannheten), aldri mot noe siden har funnet på.

## 4. Aktivering (rekkefølge)

1. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØRST, og kontroller `/infra/status` (`stepup_binding.enforced` er `true`, ingen blokkerte flagg) før du går videre; deretter `JARVIS_OWNER_UI=on` (flaten finnes ikke uten flateliste).
2. Sett `JARVIS_SITUATION_SIGNALS=on` (og eventuelt `JARVIS_SITUATION_FEEDBACK=on`) etter WPG4-runbooken.
3. Sett `JARVIS_OWNER_UI_SURFACES=situations`. Tom liste = siden viser «ingen flater aktivert». En ukjent id (skrivefeil, `*`, `all`) ignoreres og meldes i oppstartsloggen (`unknown_surface_ids`).
4. Start api-prosessen på nytt. Oppstartsloggen har linjen `owner_ui` med flatene og eventuelle `inactive`/`build_failed`.
5. Opprett rommet `home` for eierens tenant (§2), og tilsvarende `health` hvis den kilden skal brukes (`business` lages av standard-seed). Det er en database-handling for eieren/driften (ingen migrasjon eller kode gjør det), kjørt som databaseadministrator (f.eks. `psql -U postgres -d jarvis`; app-rollen er bundet av radsikkerheten):
   `INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-<eierens tenant_id>-home', '<eierens tenant_id>', 'home') ON CONFLICT (tenant_id, space) DO NOTHING;`
   `memory_space_id` er primærnøkkel for HELE tabellen, så id-en må bære tenant-id-en (en id som `home` kan være tatt av en annen tenant). Konfliktmålet er den unike nøkkelen `(tenant_id, space)` (`modules/core/src/db/migrations/001_identity.sql`): en gjentatt kjøring er uten virkning, og en opptatt id gir en synlig feil. For `health`/`business`: bytt romnavnet begge steder. Uten raden virker ikke flaten i rommet (krever ingen omstart). `ui1a-owner-ui-flow.test.ts` kjører setningen ordrett fra denne filen.
6. Rull inn nettleseren som en `web_browser`-enhet: `enroll-ticket --kind web_browser` (se WPS1-runbooken §5), åpne `/owner?enroll=<billett>` (billetten fjernes fra adressen FØR innrullingen sendes) og følg meldingene. Siden bruker samme enhetsnøkkel (IndexedDB, ikke-eksporterbar) og samme `/session/authorize` som `/control`.

## 5. Rollback

Fjern `JARVIS_OWNER_UI` (eller sett `off`) og start på nytt: siden og katalogruten finnes ikke lenger (404). Fjern kun `JARVIS_OWNER_UI_SURFACES` for «ingen flater aktivert». Ingenting i databasen endres av flaten selv; abonnement og innstillinger som er endret via flaten angres med de samme handlingene (kolonnen «Angres» i §3). Ingen migrasjon, ingen data å rydde.

## 6. Kill switch og nødbrems

Katalogen bærer `lockdown` (kill switch på ELLER ikke lesbar). Under lockdown viser siden et banner med lenke til `/control`, og ALLE skrivinger krever typet bekreftelse med teksten «kill switch er aktiv eller kan ikke leses; denne handlingen stoppes ikke av den». Det samme gjelder når et svar bærer `kill_switch: "active"|"unreadable"` eller en avvisning har `kill_switch_active`. Alle skrivingene i `situations` endrer kun Jarvis' egen konfigurasjon/tilstand (databasen); ingen har effekt utenfor Jarvis eller starter en kø-jobb, så ingen er merket `DEFERRED` av kill switch-regelen. Tabellen (rute til stoppet / ikke stoppet / bevisst unntak med kilde) står i §7 og er målt med kill switch PÅ i `apps/api/test/ui1a-owner-ui-killswitch.test.ts`.

**Fersk avlesning:** rett før HVER bekreftelse (også den andre, når serveren krever id-en på nytt) leser siden katalogen på nytt. Alt annet enn et tydelig `lockdown: false` (nettverksfeil, tidsavbrudd etter 20 s, avslag, ukjent form) regnes som lockdown. Avlesningen kan bare heve nivået; banneret slås av kun av en full oppfriskning. Banneret følger den nyeste forespørselen som har noe å si om bremsen (etter når den startet; en markør på et svar regnes som nyest), så et forsinket svar fra en eldre oppfriskning eller avlesning slår det verken av eller på igjen. Flaten oppfriskes hvert 60. sekund og med en gang fanen blir synlig igjen, aldri under en åpen dialog eller en pågående handling. Rommet fryses når handlingen startes. Begrensning: en brems som slås på mens en dialog allerede er åpen, leses ikke på nytt (skrivingene i `situations` stoppes uansett ikke av bremsen, §7).

**Ukjent utfall og mislykket oppfriskning:** «Utfall ukjent» med opplåsingsknappen tegnes på nytt etter rombytte, endret katalog og etter at flaten har vært borte, og både meldingen og opplåsingsteksten nevner rommet handlingen ble SENDT i (ikke det du ser på nå). En mislykket oppfriskning uten tydelig avslag (nettverk, tidsavbrudd, 5xx, 429, uleselig svar) river ikke panelet: skjemaverdier og meldinger består, banneret slås på (bremsen er ukjent), og en melding sier at det viste kan være utdatert. Kun 401, 403, 404 (katalogen) eller en uinnrullert enhet fjerner flaten.

**Innloggingsfrist:** hele utstedelsen av et grant (utfordring, signatur og `/session/authorize` med svaret) har en samlet frist på 15 s (andre forespørsler har 20 s). Uten svar innen fristen avvises forsøket («Innloggingen svarte ikke innen 15 sekunder. Prøv igjen.»): bremsen regnes som ukjent (skrevet bekreftelse), knappene slippes, og en ny oppfriskning eller handling starter et nytt forsøk. Et sent svar fra et forlatt forsøk brukes aldri. Forespørselen avbrytes også, så forlatte kall ikke holder nettleserens få forbindelser per origin opptatt: `/session/authorize` ved innloggingsfristen (og et utfordringssvar etter fristen fører aldri til en `authorize`), og utfordringskallet (`/devices/challenge`) i det delte enhetsskriptet ved sin egen frist på 15 s, som dermed gjelder alle sidene som bruker skriptet. 401/403 fra utfordringen eller `/session/authorize` er et tydelig avslag (flaten fjernes ved oppfriskning), også når svaret ikke kan leses.

**Feilmeldinger:** en 404 med en domenekode (f.eks. et abonnement som er fjernet et annet sted) viser eierens tekst fra katalogens `error_texts` (ellers koden); kun en rute som mangler sier «Ruten finnes ikke». Ved 400 vises serverens `code`. Feiler innloggingen ETTER at enheten er registrert, sier siden «Enheten er innrullert, men innloggingen feilet» med forklaringen (ikke «Innrullering feilet»). Når registreringen har lyktes, fjernes panelet og varselet «Enheten er ikke innrullert»; avslår serveren enhetsbeviset etterpå, kommer de igjen ved neste oppfriskning.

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

- `DEFERRED` (UI1c og senere; UI1b har bygget «Syn» og «Uavklarte utførelser», §11): flatene for øvrige domener (MC11, EV22, EX8, JX2a og resten av del C), lenke INN til `/owner` fra HUD og `/control`, preview-/readback-visning for klasse D-handlinger som har forhåndsvisning hos en leverandør (UI1b sine klasse D-handlinger har ingen: fjerning viser raden, avgjørelsen viser raden).
- `PARTIAL`: rom utenom `personal` og `business` krever `memory_spaces`-rader som ingen kode oppretter i dag (§2 og §4 trinn 5). Situasjonsrutene tar ingen `idempotency_key`; mekanismen (ny nøkkel per eierhandling, aldri gjenbrukt, aldri automatisk nytt forsøk) er bygget i siden og testet mot en syntetisk katalog. En nettleser kan i tillegg sende et POST på nytt av seg selv (f.eks. når en gjenbrukt forbindelse lukkes uten svar), så uten nøkkel kan én skriving registreres mer enn én gang.
- `PARTIAL` (vaskens kjente grenser): for å finne en hemmelighet delt av CR, CRLF, U+0085, U+2028 eller U+2029 settes linjene også sammen uten skille og med noen linjeskilletegn beholdt, og da kan vanlig tekst skjules for mye (den trygge siden), f.eks. en CRLF-kolonne med tall, to lange heks-id-er på hver sin linje eller en adresse med port fulgt av en e-postadresse på neste linje. Omvendt kan en delt hemmelighet fortsatt vises: (a) med et ord eller tall rett før eller etter, når ingen av søkene både føyer delene sammen og beholder skillet mot ordet (f.eks. en heks-streng delt av CR, med ordet etter U+2028), fordi mønsteret krever ordgrense; (b) klistret rett inntil et annet, også delt, token uten skille, når bare en vask av den helt sammensatte teksten ville gitt ordgrensen (f.eks. en heks-streng delt av CR rett foran en nøkkel delt av U+2029).
- `PARTIAL`: registreringskallet (`/devices/register`) har ingen egen frist; det startes bare av eieren (skjemaet eller billetten i adressen) og gjentas ikke av seg selv.
- `DEFERRED` (krav til UI1c-UI1e): svaret fra en skriving merkes ikke som ubetrodd i meldingen. UI1a har ingen ekstern tekst i skrivesvar (svarene er eierens egne verdier og flagg), så det er ingen gap i dag. Før en flate tar i bruk en skrivehandling som kan bære ekstern tekst i svaret, SKAL siden merke den som ubetrodd (samme `output_trust`-merking som lesinger).
- Rutedekning (L11) er bygget og kjører i vaktsuiten (§10); `DEFERRED` er 75 oppføringer (74 ruter og én rutefamilie) etter UI1b, som UI1c-UI1h og MC11 tar ned, fire av dem uten eier-økt (`UNASSIGNED`).
- `NOT VERIFIED`: alt mot en ekte NAS, en ekte enhet og en ekte brukers nettleser; real-Chromium-testen kjører lokalt i byggemiljøet (ikke i CI uten Chromium); innrulling av en `web_browser`-enhet med en ekte billett; at `enforce` er rullet ut etter WPS1-runbooken; at situasjonskildene (HA, kamera, helse, hendelser) leverer ekte data.
- Sikkerhetsmodell: siden bærer grantet kun i minnet (aldri `localStorage`/`sessionStorage`), fornyer det ved utløp, og viser `step_up_required` med innrullingsveiledning i stedet for å prøve en annen vei. Alt tekstinnhold fra svar settes med `textContent`, avkortes, og merkes «ubetrodd» der svaret sier det; ingenting tolkes som HTML, lenke eller instruks. Usynlige tegn fjernes; linjeskilletegn (CR, CRLF, U+0085, U+2028, U+2029) vises som vanlige linjeskift, og et token-lignende treff på tvers av dem skjules i sin helhet (grensene står over).

## 9. Tester og bevis

Alt kjøres som OS-bruker `postgres` (embedded Postgres nekter å starte som root): `pnpm exec vitest run --maxWorkers=2 <filer>`. Tall fra byggeøkten (ikke kjørt på NAS-en):

| Fil | Tester | Hva den låser |
|---|---|---|
| `apps/api/test/ui1a-owner-ui-flags.test.ts` | 10 | `on` er eneste PÅ-verdi, flateliste uten jokertegn, ukjente id-er meldt avkortet, ren parser (leser aldri prosessmiljøet) |
| `apps/api/test/ui1a-owner-ui-wiring.test.ts` | 21 | flagg AV gir ingenting, `invalid_flag`, `domain_disabled`/`catalog_build_failed`, bygger-vaktene (rute uten presentasjon, nøkkel uten felt, felt uten nøkkel, avkortet byggefeil), tabellen for bekreftelsesnivå (inkl. klasse D), binding `owner_ui`, ETT kall i `main.ts` med `stepUpGate.env` |
| `apps/api/test/ui1a-owner-ui-catalog.test.ts` | 23 | katalogruten mot ekte server og database: eier-port (ikke-eier, delegat, annen tenant, med `tool.denied`), `no-store`, 404-paritet med flagg AV, «katalog = ruter» for hver flaggkombinasjon, avledning av klasse/step-up/angrebarhet/tillit, `error_texts`, ingen uhåndtert feil bak et avslag |
| `apps/api/test/ui1a-owner-ui-killswitch.test.ts` | 7 | tabellen i §7 (målt), `lockdown` fail closed, katalogen lesbar under nødbrems |
| `apps/api/test/ui1a-owner-ui-source.test.ts` | 20 | siden: ingen `innerHTML`/`eval`/ekstern ressurs, nøyaktig tre `fetch`, den lukkede allowlisten er lik serverens, samme hemmelighetsvask og enhetsbevis som `/control`, nonce-CSP over ekte HTTP |
| `apps/api/test/ui1a-owner-ui-page.test.ts` | 241 | siden i fake-DOM: innlogging (med frist og avbrutte forlatte kall, avslag, feil ved første lasting, melding etter registrering) og kropper, dialog for ALL skriving, skrevet bekreftelse (destruktivt, klasse D, kill switch), fersk nødbrems før hver bekreftelse, banneret etter nyeste forespørsel, en ny idempotensnøkkel per handling og aldri nytt forsøk, «utfall ukjent» med rommet (også over omtegning og mislykket oppfriskning), katalogen som kontrakt (fail closed), innrulleringskappløpet, motstridende innhold (XSS, usynlige tegn og linjeskilletegn, token-lignende tekst), domenekodene ved 404/400 |
| `apps/api/test/ui1a-owner-ui-flow.test.ts` | 15 | den EKTE siden mot den EKTE serveren og embedded Postgres (grant, eier, step-up, revisjon, tenant-isolasjon, brems slått på etter lasting, egne 404-tekster) og runbook-setningen for rom (§4 trinn 5) |
| `modules/system/test/flows/control/ui-04.flow.test.ts` | 10 | samme flyt i EKTE Chromium (SYS1a-harnessen): innrulling med billett fra adressen, abonnement, av/på, fjerning med skrevet id, feil enhet, flagg AV; hoppes over uten Chromium-binær (`JARVIS_TEST_CHROMIUM_PATH`), og kjører da `10 skipped`, ikke grønt |
| `modules/system/test/guard/owner-ui-route-coverage.guard.test.ts` | 15 | rutedekningen (§10) med negative kontroller |
| `packages/contracts/test/stepup-binding.test.ts` | 33 | gruppen `owner_ui` i step-up-bindingen |

Mutasjonskjøring (`/tmp/lead/scratch/mutpg.py`, én mutant om gangen mot disse filene): 73 mutanter over flagg, wiring, katalog, katalogrute, `server.ts`/`main.ts`, flatebygger, bekreftelsesnivå, binding, kill switch-register, siden og rutedekningsvakten. Første kjøring drepte 67; de seks som overlevde var ekte hull i testene (ekstra kroppsfelt på katalogruten, manglende retur etter avvist grant, handling som hevder `idempotency_key`, klasse D uten skrevet bekreftelse, ukjent bekreftelsesnivå og ukjent tillit i siden) og fikk hver en test; omkjøringen av de seks drepte alle. Totalt 73 av 73 drept etter forbedringene; ingen mutant er stående som «likeverdig». Fiksrunden etter uavhengig review (samme verktøy): 37 mutanter mot fersk nødbrems, «utfall ukjent», skjulte tegn, domenekodene og de to testhullene reviewen fant (en lukket dialog uten valg, manglende `destructive`); 35 drept i første kjøring, de to overlevende (oppfriskning under en åpen dialog uten handling; kun ett skjulingspass) fikk hver en test og ble drept, og to mutanter på avslagsgrenen i innloggingen er drept. Fiksrunde 2: 29 mutanter mot innloggingsfristen, uleselig avslag, første lasting og 401, rommet i «utfall ukjent», linjeskilletegn, rekkefølgen for banneret og runbook-setningen; én overlevde i første kjøring (overlappende treff over et linjeskilletegn) og fikk en test, deretter 29 av 29 drept. Fiksrunde 3: 23 mutanter mot avbruddet av forlatte kall (siden og det delte enhetsskriptet), søket med og uten CRLF, meldingen etter registrering, sorteringen av treff, en delt hemmelighet alene, URL-passord med hale og løpenummeret på nødbremsemarkøren; alle 23 drept. Fiksrunde 4: 20 mutanter mot de nye søkepassene og mot at panelet «ikke innrullert» fjernes etter registrering; tre overlevde i første kjøring (det overlappende «Bearer»-søket og de to beregningene av hva den avsluttende vasken ville skjult) og fikk hver en test som viser lekkasjen uten dem, deretter 20 av 20 drept.

En differensialkjøring på 900 000 syntetiske tekster (6 × 150 000, generatoren er ikke del av testpakken) sammenlignet hva som vises med tre tidligere utgaver av vasken. Mot utgavene etter fiksrunde 2 og 3 (linjeskiftene beholdt) viser den nye aldri en hemmelighetsdel de skjulte, og den skjuler mer i henholdsvis ca. 9 300-9 600 og ca. 1 900-2 000 av 150 000 tekster. Mot utgaven etter fiksrunde 1 (linjeskilletegnene fjernet helt) viser den nye i 289-316 av 150 000 tekster (ca. 0,2 %) noe den utgaven skjulte, og skjuler til gjengjeld noe den viste i ca. 22 000 tekster. Restene mot denne utgaven er mest heks-strenger og noen URL-passord delt av et linjeskilletegn og klistret til et annet token (tilfellet (b) i §8).

Programindeksen: ny komponent `ua.owner-ui` og nytt fingeravtrykk for `core.contracts` (`fingerprint --write`, aldri `--bump`: versjonen står uendret); fingeravtrykket for `ua.owner-ui` er fornyet etter at kontrakten fikk `error_texts`; `program-index.ts report` gir `Funn: 0 ... Dom: OK`.

## 10. Rutedekning (L11)

`config/owner-ui/route-coverage.json` klassifiserer HVER rute i `server.ts` og i de delegerte rutemodulene (vision, situasjonssignaler, OIDC, verktøy-ledger, personlig og minnedata): `owner_ui` (en flate kaller den; flate-id står i raden), `client` (en eksisterende klientside kaller den; filene står som bevis), `webhook`, `edge_agent` (enhetsagent), `idp` (innlogging via ekstern identitetsleverandør), `dev` (helse-, drifts- og demoruter) eller `deferred` (ingen flate ennå; økt-id `UI1b`-`UI1h`, `MC<n>` eller `UNASSIGNED`, og en begrunnelse). Én rad per `METHOD /sti`, pluss rutefamilier som ikke kan listes (`/personal/dav/`).

Vakten `owner-ui-route-coverage.guard.test.ts` (kjører i guard-suiten og bruker harnessens `extractRouteLiterals`) feller (a) en ny rute uten rad, (b) en rad uten rute, (c) et økt `deferred`-tall (og et LAVERE tall til pinnen `DEFERRED_MAX` er senket i samme commit), (d) en `owner_ui`-rad som ikke står i `OWNER_UI_ENDPOINTS` (og motsatt: en kontraktrute som ikke er `owner_ui`), samt en `client`-rad uten bevis (filen finnes ikke eller kaller ikke stien), en ukjent delegert håndterer og et nytt prefiks uten dekning. Hver regel har en negativ kontroll mot en bevisst brutt kopi.

Slik legger en flate-økt til sin flate: legg rutene i `OWNER_UI_ENDPOINTS` (kontrakten) og i `ENDPOINT_ALLOWLIST` i siden, flytt radene fra `deferred` til `owner_ui` (med `surface`, uten `session` og `reason`), og SENK `DEFERRED_MAX` i vakten med nøyaktig det antallet; `owner.html`, `contract.ts` og dekningsfilen er kun-tillegg mellom øktene.

Etter UI1b (målt mot dekningsfilen): 143 ruter og 1 rutefamilie, `owner_ui` 26, `client` 24, `webhook` 9, `edge_agent` 3, `idp` 2, `dev` 5 og `deferred` 75 (74 ruter og familien): UI1c 4, UI1d 2, UI1e 7, UI1f 26, UI1g 1, UI1h 23, MC11 8 og `UNASSIGNED` 4 (`DEFERRED_MAX` 87 -> 75).

Tall ved UI1a: 141 ruter og 1 rutefamilie. Før UI1a fantes ingen dekningsfil (0 av 141 klassifisert). Nå: `owner_ui` 14 (de 12 situasjonsrutene, siden `GET /owner` og katalogen), `client` 23, `webhook` 9, `edge_agent` 3, `idp` 2, `dev` 5 og `deferred` 86 (85 ruter og familien): UI1b 12, UI1c 4, UI1d 2, UI1e 7, UI1f 26, UI1g 1, UI1h 23, MC11 8 og `UNASSIGNED` 3 (`/brief`, `/tasks/submit`, `/finance/actions`: ingen økt eier dem ennå).

## 11. UI1b: flatene «Syn» (`/owner#vision`) og «Uavklarte utførelser» (`/owner#ledger`)

**Status `DORMANT` og `NOT VERIFIED`.** Samme flagg, samme side, samme grant- og eierport som §1-§9: flatene er AV til `JARVIS_OWNER_UI=on`, `enforce` er satt og flate-id-en står i `JARVIS_OWNER_UI_SURFACES`. Ingen migrasjon, ingen ny avhengighet, ingen ny rute, ingen ny skrivevei: hver knapp kaller en rute som fantes fra før (`/vision/*`, `/tool-ledger/*`). `CORE_DEPENDENCY_DECISION_REQUIRED=false`.

### 11.1 Aktivering

1. Fullfør §4 trinn 1 (`enforce` FØRST, deretter `JARVIS_OWNER_UI=on`).
2. «Syn» krever at visjonsrutene er montert (`JARVIS_VISION_ENABLED=on`, `docs/runbooks/WPG3_VISION.md`); uten dem meldes flaten `inactive` (`domain_disabled`). Status- og oppbevaringsblokkene vises bare når tjenesten finnes. «Uavklarte utførelser» har ingen egen forutsetning: ledger-rutene monteres alltid (flagget `JARVIS_TOOL_LEDGER_RECONCILE` styrer bare det automatiske utløpssveipet, ikke rutene).
3. Sett `JARVIS_OWNER_UI_SURFACES=situations,vision,ledger` (eller et utvalg) og start på nytt. Oppstartsloggen `owner_ui` viser flatene. Nettleseren innrulleres som i §4 trinn 6.
4. «Syn» velger rommet `home` som standard (kameraer hører normalt hjemme): opprett raden for `home` som i §4 trinn 5, ellers avviser `/session/authorize` rommet. «Uavklarte utførelser» er ikke rombundet (grantet for `personal` brukes).

### 11.2 Rute til flate

Klasse, step-up og nødbrems-virkning er AVLEDET (rutetabellene, nødbremse-registeret og runbook-klassene i WPG3 §4) og låst av tester. Ingen enhetsrute (`/vision/capture/pending`, `/vision/capture/upload`) er en eierflate.

| Rute (alle `POST`) | Flate / seksjon | Type | Klasse | Step-up | Bekreftelse før trykk | Angres | Kill switch |
|---|---|---|---|---|---|---|---|
| `/vision/status` | Syn / Status | les | A | nei | ingen | (lesing) | `read` |
| `/vision/cameras/list` | Syn / Kameraer | les (kun metadata, aldri bilder) | A | nei | ingen | (lesing) | `read` |
| `/vision/cameras/register` | Syn / Kameraer | skriv | B | ja | dialog | `cameras/remove` | `config` |
| `/vision/cameras/update` | Syn / Kameraer (radskjema) | skriv, kun endrede felt | B | ja | dialog | sett forrige verdier tilbake | `config` |
| `/vision/cameras/remove` | Syn / Kameraer (radknapp) | skriv, destruktiv | D | ja | TYPET (kamera-id) | kan IKKE angres (bilder slettes; historikk beholdes til egen oppbevaringstid) | `stop` |
| `/vision/capture/request` | Syn / Kameraer (kun iPhone) | skriv, ny nøkkel per trykk | C | ja | dialog | kan IKKE angres (ingen avbryt-rute; utløper selv) | `effect` |
| `/vision/last-seen` | Syn / Sist sett | les (ubetrodd modelltekst) | A | nei | ingen | (lesing) | `read` |
| `/vision/inventory` | Syn / Inventar | les (ubetrodde etiketter) | A | nei | ingen | (lesing) | `read` |
| `/vision/retention/get` | Syn / Oppbevaring | les | A | nei | ingen | (lesing) | `read` |
| `/vision/retention/set` | Syn / Oppbevaring | skriv | B | ja | dialog; ved KORTERE vindu svarer serveren 409 og krever skrevet rom (ny eierhandling) | sett vinduet tilbake (utløpte data kommer ikke tilbake) | `config` |
| `/tool-ledger/queue` | Uavklarte utførelser | les (ubetrodd leverandørreferanse) | A | nei | ingen | (lesing) | `read` |
| `/tool-ledger/resolve` | Uavklarte utførelser (radskjema) | skriv, destruktiv, radens egen nøkkel | D | ja (serveren krever signert økt for klasse C, D og ukjent verktøy; B med eierport) | avkrysning «sjekket hos leverandøren» (aldri forhåndsutfylt); dialogen viser ALLE radens kolonner; TYPET «verktøy.handling.nøkkelslutt» (de siste 8 bokstavene/tallene i radens nøkkel) | kan IKKE angres | `config` |

Avbrytes den skrevne dialogen etter serverens 409 (forkortet oppbevaring), sier siden at ingenting er endret (ett kall er sendt og avvist); avbrytes den første dialogen, sier den at ingenting er sendt.

Regler siden holder: idempotensnøkkelen lages på nytt for hver eierhandling (opptak) og gjenbrukes aldri, unntatt ledger-avgjørelsen der `idempotency_key` er radens egen nøkkel og sendes ordrett; under nødbrems skrives handlingens id, men den sendes aldri som bekreftelsesfelt; tapt svar gir «utfall ukjent», handlingen låses og teksten viser til lesingen; tekst fra kameraer, modell og leverandør vises som tekst (aldri lenke, HTML eller forespørsel), merket ubetrodd og avkortet.

### 11.3 Kill switch-tabellen for de nye rutene (målt)

Målt mot ekte `createApiServer`, ekte visjons- og ledgertjenester og embedded Postgres, med bremsen PÅ og uleselig (`apps/api/test/ui1b-owner-ui-killswitch.test.ts`; testen låser tabellen mot registeret):

| Rute | Bremsen PÅ | Bremsen uleselig |
|---|---|---|
| lesingene (`status`, `cameras/list`, `last-seen`, `inventory`, `retention/get`, `tool-ledger/queue`) | uberørt | uberørt |
| `cameras/register`, `cameras/update`, `retention/set`, `tool-ledger/resolve` | ikke stoppet; svaret bærer `kill_switch: "active"` | ikke stoppet; `"unreadable"` |
| `cameras/remove` | bevisst unntak (reduserer risiko), virker | virker |
| `capture/request` | STOPPET: `503 effect_blocked` (`kill_switch_active`), ingen rad | STOPPET (`kill_switch_unreadable`), ingen rad |

Siden viser banneret og krever skrevet bekreftelse for HVER skriving under bremsen, med forskjellig tekst: «serveren avviser denne handlingen så lenge bremsen er på» (opptaket) eller «denne handlingen stoppes ikke av den» (resten). En brems slått på et annet sted leses på nytt rett før hver bekreftelse (og ellers ved neste oppfriskning).

### 11.4 Rollback

Fjern `vision`/`ledger` fra `JARVIS_OWNER_UI_SURFACES` (eller slå av flagget) og start på nytt: flatene finnes ikke i katalogen. Ingenting i databasen endres av flatene selv; endringer gjort via dem angres med kolonnen «Angres» i §11.2. Ledger-avgjørelser kan ikke angres.

### 11.5 `DEFERRED` / `PARTIAL` / `NOT VERIFIED`

- `DEFERRED`: «fjern kamera OG historikken» (hendelser, inventar, vektorer) finnes ikke i noen rute og er ikke bygget (hører til UI1g); avbryt av en opptaksforespørsel har ingen rute (`VisionCaptureService.cancel` finnes, men er ikke eksponert); visning av bilder.
- `PARTIAL`: rom utenom `personal` og `business` krever `memory_spaces`-rader som ingen kode oppretter (§2); ledger-raden kan ikke forhåndsvises hos leverandøren (eieren sjekker selv).
- `NOT VERIFIED`: alt mot NAS, ekte kameraer, ekte iPhone-opptaker, ekte Home Assistant og ekte leverandørutførelser; Chromium-flyten UI-05 kjører lokalt (hoppes over uten binær).

### 11.6 Tester og bevis (UI1b)

| Fil | Tester | Hva den låser |
|---|---|---|
| `apps/api/test/ui1b-owner-ui-catalog.test.ts` | 21 | katalog = ruter for hver domenekombinasjon, eierport (ikke-eier, delegat, annen tenant), flagg-AV-paritet, `no-store`, avledning av klasse/step-up/nødbrems/bekreftelsesnivå, step-up håndheves FØR skriving, fail-closed felles avledning |
| `apps/api/test/ui1b-owner-ui-page.test.ts` | 29 | siden i fake-DOM: tabeller, skjema og dialoger, ny nøkkel per trykk, radens nøkkel, to like rader gir ulike dialoger, «utfall ukjent», forkorting med 409 og skrevet rom, avbrudd før og etter avslaget, avslåtte opptak, nødbrems-tekster, åpent radskjema overlever oppfriskning |
| `apps/api/test/ui1b-owner-ui-adversarial.test.ts` | 17 | ubetrodd innhold er inert (XSS, skjulte tegn, token-former), ondsinnet katalog forkastes (endepunkt utenfor listen, identitetsfelt, annen radnøkkel, senket bekreftelsesnivå), avslag (usignert, feil kanal, utløpt grant) og brems slått på etter lasting |
| `apps/api/test/ui1b-owner-ui-killswitch.test.ts` | 26 | tabellen i §11.3 mot ekte server og database |
| `apps/api/test/ui1b-owner-ui-flow.test.ts` | 7 | hele reisen mot ekte server: database- og revisjonsrader, nødbrems, feil identitet/tenant, flagg AV |
| `modules/system/test/flows/control/ui-05.flow.test.ts` | 10 | samme reise i EKTE Chromium mot ekte `main.ts` (de øvrige sidene og `/control/centers` uendret, kryss-tenant-probe, nødbrems, flagg AV); hoppes over uten Chromium |

Fiksrunde etter uavhengig gjennomgang: fem mutanter mot rettelsene (dialogen, nøkkelslutten, avbruddsmeldingen, `.quoted` i radskjemaet, opptakets feiltekster) er alle fanget.

Mutasjonskjøring (`/tmp/lead/scratch/mutpg.py`): 39 mutanter over felles avledning, flatebyggere, wiring, flagg, katalogrute, kontrakt, side og dekningsfil, pluss 2 i `main.ts`-koblingen (kjørt med UI-05). Første kjøring drepte 40 av 41; den overlevende (bekreftelsesfeltene sendt også når verdien er handlingens id under nødbrems) var et testhull som fikk en egen test, og er deretter drept.

