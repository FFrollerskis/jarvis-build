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

Fylles ved avslutning av økten (se rapporten); ingen rute i flaten har effekt utenfor Jarvis.

## 8. `DEFERRED` / `PARTIAL` / `NOT VERIFIED`

- `DEFERRED` (UI1b og senere, ikke i UI1a): flatene for øvrige domener (MC11, EV22, EX8, JX2a og resten av del C), lenke INN til `/owner` fra HUD og `/control`, preview-/readback-visning for klasse D (det finnes ingen klasse D-handling i `situations`).
- `PARTIAL`: rom utenom `personal` krever `memory_spaces`-rader som ingen kode oppretter i dag (§2). Situasjonsrutene tar ingen `idempotency_key`; mekanismen (ny nøkkel per eierhandling, aldri gjenbrukt, aldri automatisk nytt forsøk) er bygget i siden og testet mot en syntetisk katalog.
- `PARTIAL`: rutedekningsfilen `config/owner-ui/route-coverage.json` og ratchet-vakten (se rapporten for status).
- `NOT VERIFIED`: alt mot en ekte NAS, en ekte enhet og en ekte brukers nettleser; real-Chromium-testen kjører lokalt i byggemiljøet (ikke i CI uten Chromium); innrulling av en `web_browser`-enhet med en ekte billett; at `enforce` er rullet ut etter WPS1-runbooken; at situasjonskildene (HA, kamera, helse, hendelser) leverer ekte data.
- Sikkerhetsmodell: siden bærer grantet kun i minnet (aldri `localStorage`/`sessionStorage`), fornyer det ved utløp, og viser `step_up_required` med innrullingsveiledning i stedet for å prøve en annen vei. Alt tekstinnhold fra svar settes med `textContent`, avkortes, og merkes «ubetrodd» der svaret sier det; ingenting tolkes som HTML, lenke eller instruks.

## 9. Tester og bevis

Fylles ved avslutning av økten (kommandoer og antall står i rapporten `/tmp/lead/UI1a-report.md` og i commit-meldingene).
