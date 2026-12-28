# Systemflyter: ekte api og worker mot FakeWorld (SYS1a)

**Formål:** vise at hele komposisjonen henger sammen. De ekte inngangene (`apps/api/src/main.ts`, `apps/api/src/worker-main.ts`)
startes som OS-prosesser mot ekte Postgres (embedded, ekte migrering, runtime-roller uten superuser/BYPASSRLS), og alle ytre
grenser (modell, Telegram, ...) er en lokal **FakeWorld** på loopback. Ingen produksjonskode endres for å få det til, og ingen
omgåelsesvariabler finnes.

**Hermetisk grønn er IKKE «verifisert».** Alt her er kodet og hermetisk testet. Ekte NAS, ekte leverandører, mikrofon/kamera og
ekte Docker-nett er `NOT VERIFIED` (§7).

## 1. Kjøring

Embedded Postgres nekter å kjøre som root: kjør som OS-bruker `postgres`, med lav prioritet og tidsgrense.

```bash
chmod -R a+rX modules/system config/system   # kun hvis filene er laget av root
su postgres -s /bin/bash -c 'export HOME=/tmp/pg-home PATH=/opt/node22/bin:$PATH; cd <repo> && nice -n 10 timeout -k 5 600 pnpm test:system'
# én flyt:  ... pnpm test:system modules/system/test/flows/core/ch-01.flow.test.ts
```

- `pnpm test:system` = `vitest run --config vitest.system.config.ts --maxWorkers=1`: én tung testfil om gangen (hver fil starter egen
  Postgres og egne prosesser; ca. 8 til 16 s per fil). Ikke kjør flere flyter parallelt, og ikke start dem på en maskin med høy last.
- Standard-suiten (`pnpm test`) ekskluderer `modules/system/test/flows/**`; de **raske vaktene** i `modules/system/test/guard/**`
  kjører der (og med `pnpm exec vitest run modules/system/test/guard`).
- Typecheck: `cd modules/system && pnpm exec tsc --noEmit -p tsconfig.json`.
- Feilsøking: `SYS_KEEP_TMP=1` (settes kun for testløperen, aldri for de spawnede prosessene) beholder tmp-mappen med prosessloggene
  (`logs/*.log`) og sporene (`*.traces.jsonl`). En feilet oppstart viser loggtail i feilmeldingen.

## 2. Delene

| Del | Fil (`modules/system/src/`) | Rolle |
|---|---|---|
| `System` | `harness.ts` | Én instans per testfil: DB, FakeWorld, `startApi()`, `startWorker()`, `assertClean()`, `stop()` |
| `SystemDb` | `system-db.ts` | Embedded Postgres, ekte `migrate-main.ts`, runtime-roller, eier-seed, `addTenant()` for kryss-tenant |
| `ProcessManager` | `process-manager.ts`, `proc-table.ts` | Spawner de ekte inngangene i egen prosessgruppe, readiness med tak, loggtail, `restart()`, dreper hele gruppen. Eierskap til en gruppe er (pid, starttid) fra `/proc`, aldri pid alene; nødopprydding ved `exit`, SIGINT og SIGTERM (§7) |
| `sys-preload.mjs` | `preload/` | `node --import` (kun testmiljø): ruter kjente leverandørverter til FakeWorld, blokkerer og logger alt annet utgående, håndtrykk før oppstart |
| `FakeWorld` | `world/` | `127.0.0.1:0`, én fil per leverandør i `world/vendors/`, forespørselslogg, skriptbar, `unexpectedEgress()` |
| `OwnerDevice` | `owner-device.ts` | Ekte Ed25519-enhetsnøkkel, ekte billett-CLI, `/devices/register`, `/session/authorize`, `/chat` (JSON og SSE) |
| Hjelpere (SYS2a) | `scheduler.ts`, `frozen.ts` | `settleDailySchedulers` markerer api-ets daglige jobber som kjørt i dag før oppstart (flyter over ett minutt, se «Kjente hull (SYS2a)»); `scanFrozenSurface` leter i produksjonskilden etter spor av en frosset funksjon (EV-02) |
| `Rows`, `LogScanner` | `rows.ts`, `log-scanner.ts` | Leser revisjon/kost/meldinger/trace som runtime-rolle under RLS (`isolationReport`, med `proven`/`blind`, §7); hemmeligheter (kanarier, §5), feillinjer (`*_failed`, `*_error`, `*_unhandled*`, `startup_failed`, ...) og ALL stderr i prosesslogger (§5, «stderr-regelen») |
| Flytregister | `flows.ts`, `config/system/flows.json` | 81 rader fra flytmatrisen (76 + UI-04, nettleserflyten for eier-flaten, + OP-08, OP-09, OP-14 og OP-15 fra WP-OPS2b: backup-katalog, off-site-retensjon, byggeportene `pnpm ci:gates` og forsyningskjede-funnene; de fire er `planned`, dekket av tester under `ops/` og `modules/core/test`); `defineFlow(id)` knytter en testfil til en rad og registrerer testene selv; `defineSelfCheck()` er den ene selvkontrollfilen utenfor matrisen |

## 3. Profiler og flagg

- Profil = `infra/local/profiles/<navn>.env` med seksjonene `[all]`, `[api]`, `[worker]`, `[migrate]`. `baseline` har alle flagg AV
  (`JARVIS_ENV=dev`). `full` (WP-SYSXX) har alle flagg i flaggregisteret på, unntatt dem registeret gir et begrunnet unntak; verdier som må
  komponeres per kjøring (FakeWorld-adresser, midlertidige mapper, falske nøkler) settes av `test/support/full-runtime.ts`. Voice-profil finnes
  ikke ennå.
- Flaggregisteret `config/system/gates.json` klassifiserer HVER variabel i `service-env.mjs` (flagg, tilkobling, konfigurasjon, infrastruktur,
  reservert). Et nytt flagg uten rad gjør `flags.guard` rød; legg det inn med AV-verdien og verdien i `full` (og i `full.env`), eller med en
  konkret `waiver`.
- Prosess-env bygges KUN av `buildServiceEnv`: nøklene tjenesten får i produksjon (`SERVICE_ENV[tjeneste]` i `infra/local/service-env.mjs`)
  pluss profil og per-kjøring-verdier. Navn utenfor listen, test-only-nøkler og hemmelighetsnavn avvises. Harnessen arver ingenting
  fra testprosessen, og hver spawnet prosess får `NEVER_IN_RUNTIME` assertert tom.
- Et flagg en flyt slår på settes med `system.startApi({ flags: { NAVN: "verdi" } })` og MÅ stå i radens `flagsOn` (vakten sjekker det).
- Hemmeligheter i fixtures komponeres i kjøretid og er aldri leverandørformede; profilene har ingen hemmeligheter.

## 4. FakeWorld

- SYS1a hadde to leverandører: modell (OpenAI-kompatibel `chat/completions`, med og uten SSE; lokale URL-er peker på `<world>/model/<id>`,
  hostede verter rutes av preloaden) og Telegram Bot API. SYS2a la til verktøykall i modell-fakeen (`script({ kind: "tool_calls", ... })`), Google
  (`vendors/google.ts`: OAuth-token, Gmail- og Kalender-lesing) og GitHub (`vendors/github.ts`: repo, pull requests og issues, kun GET). WP-MC7b la til Stripe
  (`vendors/stripe.ts`: kun `POST`/`GET /v1/refunds`). WP-SYS5 la til Slack (`vendors/slack.ts`: `chat.postMessage`, `chat.delete`, `conversations.history`/`replies`),
  Twilio (`vendors/twilio.ts`: kun `POST .../Messages.json`), Google Contacts-listing (People API, i `vendors/google.ts`) og en feilbryter i Telegram-fakeen
  (`failNext`). WP-SYS9 la til Home Assistant (`vendors/homeassistant.ts`: `GET /ha/api/states/<id>` og tjenestekallene for lås, alarm og port, med brytere for feil, fastkjøring og overgangstilstander;
  brukes via `JARVIS_HA_BASE_URL=<world>/ha`), Brave-websøk (`vendors/brave.ts`: kun `GET /res/v1/web/search`, verten rutes av preloaden, fake-id `WS`) og tekstvedlegg i Gmail-meldinger
  (i `vendors/google.ts`). Hver fake modellerer KUN det
  produksjonskodens egen transport sender og leser; filhodet sier hva som er lest i koden, hva som er sitert fra leverandørens dokumentasjon (med URL, lesedato og
  ordrett sitat) og hva som er `NOT VERIFIED`. En fake beviser vår side av kontrakten, aldri leverandørens oppførsel.
- Utgående trafikk fra api og worker blokkeres og logges av preloaden, **per vektor og bevist per vektor** (ikke «alt»): `fetch`, sockets
  (`net`, TLS, HTTP/2, WebSocket, pg), unix-sokler utenfor harnessens tmp-mappe, dns (`lookup`, `resolve*`, `reverse`, `lookupService`, også
  `promises` og `Resolver`), dgram (`send`, `connect`), prosessstart (`spawn`/`exec`/`fork`, også de synkrone), `worker_threads`
  (`eval`/`data:`, og alltid med preloaden), `process.binding` mot nettverks- og prosessmodulene, og `listen` utenfor loopback (en `listen` uten vert
  skrives om til 127.0.0.1). Hver vektor har egne rader i `test/guard/egress-matrix.guard.test.ts` (blokkert, feilkode, logget med `seq`/`ts`/`proc`,
  kontroller som skal slippe gjennom) og en selvtest som kjører inne i prosessene (`proc.selfTest()`; probene står i loggene som `probe:true` og
  teller ikke). Barneprosessene får en TOM `PATH` (en mappe harnessen eier). En forespørsel mot FakeWorld som ingen leverandør kjenner teller også.
  **En flyt feiler hvis `world.unexpectedEgress()` ikke er tom** (`await system.assertClean()`). Grensene står i §7 «Kjente hull».
- Ny leverandør: én ny fil i `world/vendors/`, oppføring i `VENDOR_REGISTRARS` og i `world/hosts.ts` (`VENDOR_HOSTS`). Vakten
  `hosts.guard.test.ts` krever at hver ekstern vert i produksjonskoden er klassifisert; antall verter uten fake er en ratchet som bare kan gå ned.

## 5. Slik legger du til en flyt

1. Finn raden i `config/system/flows.json` og sett `status: "tested"`; fyll `flagsOn`, `fakes`, `negative`, `tenantProbe`.
   Klasse D-flyter MÅ ha negativ test; `tenantProbe: false` krever forklaring i `note`. Er bare en del av radtittelen koblet, blir raden
   stående `planned` med `partialProof: true` og en `note` om hva som mangler: flytfilen for den koblede delen kjører da som vanlig, og id-en pinnes i `partialProofIds`.
2. Lag `modules/system/test/flows/<gruppe>/<id i små bokstaver>.flow.test.ts` (mal: `core/ch-01.flow.test.ts`). Filen har nøyaktig ett
   `const flow = defineFlow("<ID>");` (bokstavelig id) og skriver testene som `flow.step("navn", async () => { ... })`,
   `flow.negative("navn", ...)` og `flow.tenantProbe("navn", ...)`, hver som en ren setning direkte i `describe`-kroppen. Disse kallene
   REGISTRERER selve testen (og kjører `expect.hasAssertions()` først); en bar `flow.negative("navn")` uten funksjon, `it`/`test`/`skip`/
   `only`/`todo`, tomme steg og `process.env` er forbudt (se punkt 5).
3. `beforeAll`: `System.create({ label })` og `startApi()` (eventuelt `startWorker()`); `afterAll`: `await system.stop()` og
   `flow.assertObligations()`. Forpliktelsene (minst ett steg; negativ test og tenant-probe der raden krever dem) telles KUN fra
   BESTÅTTE tester; en feilet, hoppet over eller utelatt negativ test teller ikke. Flyten avsluttes med de to setningene
   `expect(await system.startupFailures()).toEqual([]);` og `await system.assertClean();` direkte i kroppen til en flyttest.
   **Sluttkontrollen står i SISTE `flow.*`-kall** (kallet som kjører sist i filen; for selvkontrollen i det første), som setninger i kroppen til
   funksjonen, og INGEN setning foran dem i samme funksjon kan inneholde en `return` (heller ikke en betinget): et tidlig `return` ville hoppet over
   sluttkontrollen uten at noen ser det. En `return` inne i en nøstet funksjon (en callback) teller ikke. Vakten gir `return_before_final_check:<linje>`.
   Et steg ETTER sluttkontrollen avvises også (da kjører ikke kontrollen sist).
   **Stille død er en feil.** `startupFailures()` melder `<navn>: process_exited_unexpectedly code=<k> signal=<s>` for hver tjeneste (api, worker) som
   var ferdig startet og døde uten at harnessens `stop()` ba om det (OOM, krasj uten logglinje, drap utenfra), også etter en `restart()`. En flyt som med
   vilje dreper en prosess (for eksempel SIGKILL av en worker) må først vise at dødsfallet er sett (`startupFailures()` inneholder linjen) og deretter
   tillate det med `system.allowProcessExit("worker", "begrunnelse på minst 12 tegn")`; ukjent navn eller kort begrunnelse kaster. Tillatelsen gjelder
   navngitt prosess (alle generasjoner) og resten av kjøringen. En engangs-CLI som avslutter med kode 0 (uten readiness) er ferdig, ikke død.
4. Kryss-tenant: `system.db.addTenant("b")` og en egen `OwnerDevice` for B; bevis at A aldri ser B (`Rows.visibleTo`, `isolationReport`).
5. Vaktene i standard-suiten (flytene selv kjører ikke der) håndhever punktene over: `flows.guard.test.ts` (pinnede tall og ID-lister,
   se under) og `flow-rules.guard.test.ts` (syntaksvakten `test/support/flow-file-rules.ts` leser filene som syntakstre, og hver regel har en
   negativ kontroll mot en bevisst brutt fil).
6. Kjør flyten tre ganger på rad; alle tre må være grønne.
7. **Flyt i ekte nettleser (UI-04, `flows/control/ui-04.flow.test.ts`).** Hjelpekoden ligger i `test/support/browser.ts`, ikke i flytfilen (flytreglene forbyr `process.env` og `skipIf` i flytfiler):
   flytfilen importerer `describe` derfra i stedet for fra vitest, og hele suiten (med hooks) HOPPES OVER (feiler ikke) når Chromium-binæren mangler (`JARVIS_TEST_CHROMIUM_PATH`, standard
   `/opt/pw-browsers/chromium`; samme mønster som `apps/browser-gateway/test/engine-egress.test.ts`). `playwright` er ikke en avhengighet i `modules/system` (ingen lockfile-endring): pakken løses
   fra `apps/browser-gateway` med `createRequire`, kun i test. Nettleseren kan bare nå `127.0.0.1` (ingen proxy, andre verter løses ikke, ingen bakgrunnsnett), åpnes én gang per fil, og lukkes i
   `afterAll` FØR `system.stop()`. Siden under test får enhets-id-en sin satt i `localStorage` før skriptene kjører, så billetten fra `issueEnrollmentTicket({ kind: "web_browser" })` er bundet til den.
   Kjøres som OS-bruker `postgres` (som alle flyter): `pnpm test:system -- modules/system/test/flows/control/ui-04.flow.test.ts`. Rapporter ANTALL kjørte tester, ikke «grønn».

**Ratchetene er eksakte.** `planned`-tallet, settet av `tested`/`blocked_external`-rader og av delbevis, listene over rader uten negativ test og uten
tenant-probe og en digest over (id, status, klasse, N/T-flagg) er pinnet i `flows.guard.test.ts` med `toBe`/`toEqual`; en endring, også
en forbedring, må skje samtidig i registeret og i vakten, så ingen rad flytter seg stille. Det samme gjelder `UNFAKED_HOSTS_MAX`.

**Selvkontrollen** (`flows/core/sys-selfcheck.flow.test.ts`, `defineSelfCheck()`, ikke en matriserad) beviser at kontrollene selv biter:
en isolasjonsrapport med positiv kontroll (en bevisst for åpen RLS-policy må gi brudd for begge tenants), logg-skanneren (kanari, feillinjer
og stderr), `assertClean()` mot en prosess som forsøker utgående trafikk, og `world.unexpectedEgress()`. Hver slik negativ test må feile
på en ødelagt kontroll; uten dem kan en tom kontroll gi grønt uten at noen ser det.

**stderr-regelen.** I en ren kjøring skal stderr til api og worker være tom, bortsett fra linjer en regel eksplisitt tillater
(`PROFILE_STDERR_ALLOW` i `harness.ts`, i baseline kun én: konstitusjonen er usignert). `system.startupFailures()` feiler på (a) feillinjer
på hvilken som helst strøm (`FAILURE_LINE`: navn som ender på `_failed`/`_failure`/`_error`/`_unhandled*`/`_refusing_to_start`, `startup_failed`,
`ToolManifestViolationError`, `UnhandledPromiseRejection`, `Uncaught...`) og (b) ALLE andre stderr-linjer (også uten `msg`). En flyt som med
vilje utløser en feillinje (f.eks. DB-nedetid) må først bevise at linjen finnes (`startupFailures()` inneholder den) og deretter tillate den
med `system.allowStderr({ msg, match?, reason })`; `reason` må være en ekte begrunnelse (minst 12 tegn) og regelen gjelder kun den flyten.
Historikken per prosess (alle generasjoner) holdes i minnet som de første 256 kB uavkortet pluss de siste 4 MB; det imellom er merket
`--- N tegn utelatt ---`. En tidlig feillinje forsvinner altså ikke bak 4 MB senere utdata (loggfilene på disk er alltid komplette).
`startApi()` velger en ny port for hvert nytt startforsøk (EADDRINUSE eller tidsfrist), ikke den som allerede var tatt.

**Kanarier.** Hemmelighetene harnessen selv lager skannes det etter i ALLE prosesslogger, ved siden av de faste mønstrene: databasepassordet til
runtime-rollen (registreres av `SystemDb`), hver innrulleringsbillett (`enrollment_ticket:<enhet>`), hver enhetsnøkkel (`device_key:<enhet>`, base64-kroppen til
PKCS8-nøkkelen) og hvert grant (`grant:<enhet>:<n>`). Den som lager en hemmelighet registrerer den (`SecretSink`, `LogScanner.addCanary`); `canaryNames()` viser
kun navnene. Det eneste unntaket er billett-CLI-ens egen logg (`enroll-ticket-<n>.log`), som viser billetten for eieren med vilje. Verdier under åtte tegn
ignoreres. En ny hemmelighet en flyt lager (nytt token, ny nøkkel) MÅ registreres på samme måte, ellers skannes det ikke etter den.

## 6. Regler

- **Ingen produksjonsendring** for å få en flyt til å virke. Trenger flyten det: stopp og meld behovet (egen pakke).
- **Ingen omgåelsesvariabler** og ingen flagg tjenesten ikke får i produksjon.
- **Ekte identitet:** ekte Ed25519-enhetsnøkler og ekte signerte godkjenninger; aldri stubbet identitet eller grant.
- **Alle ytre grenser via FakeWorld;** utgående trafikk utenfor blokkeres, logges og feiler flyten.
- **Alle ventinger har tak** (oppstart, readiness, stopp). Ved vanlig stopp, `exit`, SIGINT og SIGTERM dreper harnessen hele prosessgrupper, stopper Postgres og
  fjerner datamappen og tmp-mappen; api og worker følger dessuten testløperen i døden (`disconnect` gir `exit(143)`). Det gjelder IKKE SIGKILL av testløperen
  (§7, «Opprydding og SIGKILL»). Ingen foreldreløse betyr her: ingen etter en avslutning harnessen får kjøre kode i.
- **Negative påstander bevises med et stille vindu forankret i en positiv hendelse** (poll med tak, så «ingen ny hendelse i N ms»), ikke med en fast `sleep`.
  Et vindu kan aldri bevise at en effekt aldri kommer; det kan bare utelukke effekter innenfor vinduet (§7, «Kjente hull (tid)»).
- **Syntetiske data** (repoet er offentlig); ingen personnavn, verter eller hemmeligheter i fixtures.
- Hver flyt har negativ test og kryss-tenant-probe (eller en begrunnet unntaksnote i registeret).

## 7. Grenser: det dette IKKE beviser (`NOT VERIFIED`)

- **NAS og ekte Docker-nett** (compose-nettverk, volumer, `docker.sock`, Home Assistant, ekte vault/Infisical): ikke kjørt her.
- **Ekte leverandører:** ingen ekte modell, Telegram, bank, e-post, kalender eller annen ekstern tjeneste; kun FakeWorld. Ikke dekket i
  modell-fakeen ennå: Anthropic `/v1/messages`, Gemini `:generateContent`, Ollama `/api/chat`; de fleste leverandørvertene har ingen fake
  (tallet står som ratchet i `hosts.guard.test.ts`).
- **Prisberegning er ubevist:** budsjettgrensene (godkjenningsnivå og hardgrense) bevises med kostnadsrader flyten selv seeder via admin-SQL (250 000 og
  300 000 øre), og den lokale modellen bokføres med `amount_ore=0`. Hva en hostet modell faktisk koster per token og hvordan det summeres er ikke kjørt. Testen
  «forrige måned teller ikke» er kalenderavhengig: i januar ligger forrige måned i et annet år, så en vindusfeil «måned» til «år» kan da ikke skilles ut.
- **Databaseutfall** er bevist for api-et (CH-01: rollen mister LOGIN, `/ready` og `/health` gir 503, `/live` 200, alt er tilbake etterpå); worker og
  bakgrunnsløkker under utfall er ikke kjørt, og feillinjene fra utfallet må flyten tillate eksplisitt (`system.allowStderr`).
- **Mikrofon, kamera, høyttaler og nettleser:** voice-gateway og browser-gateway startes ikke i SYS1a.
- **Flagg PÅ:** voice-flytene er `planned`. Profilen `full` er bevist delvis (XX-02..XX-04, se «Kjente hull (SYSXX: full-profilen)»).
- **Tid:** preloaden har en forberedt tidsflytt og registrerer lange intervaller, men full klokkeakselerasjon er ikke tatt i bruk av noen flyt.
- **Egress-sperren er i prosessen, ikke i operativsystemet.** Preloaden patcher Node-nivå (`fetch`, sockets, dns, dgram, prosessstart, workers,
  `process.binding`, `listen`) i api- og worker-prosessen selv. Den sendes som `--import` på kommandolinjen (aldri via `NODE_OPTIONS`). Målt
  etter oppstart i baseline (XX-01, `/proc/*/stat`): hver prosessgruppe har kun node-lederen, ingen barn, og lytter kun på loopback.

### Kjente hull (egress og prosesser)

Ingen av disse er en antakelse; hver er en kjent grense. «Blokkert og logget» gjelder de vektorene matrisevakten viser, ikke alt som er mulig.

- **Ingen sperre på OS-nivå** (nettverks-namespace, `docker --network none`, brannmur): det som går utenom Node sine moduler ses ikke. Det som
  gjenstår som kjent hull, etter at matrisen dekker `execve`, `inspector.open`, `dgram.bind`, getter-/TOCTOU-kopiering av tilkoblingsargumenter
  og `::ffff:`-former av «ubundet adresse»:
  - **Native tillegg** (`.node`-filer, `process.dlopen`) kan åpne sokler uten å gå via noen patchet funksjon.
  - **`process.binding` utover de sju navnene:** blokkeres kun for `tcp_wrap`, `udp_wrap`, `cares_wrap`, `pipe_wrap`, `tls_wrap`, `process_wrap` og
    `spawn_sync`; andre interne bindinger er ikke systematisk undersøkt. Delta-review 2 fant at minst én diagnostikk-binding har nettvirkning og
    ennå ikke er blokkert (utsatt til SYS1b; ingen kjent bibliotekkode kaller den, kun bevisst omgåelse).
  - **Intet OS-lag** (se over). Anbefalt for SYS1b/PROF1: kjør prosessene i `unshare -n` eller `--network none` i tillegg til preloaden (utsatt).
  - **IPv6 er ikke kjørt** (se «Bevis for rene IPv6-former» under).
- **Prosessstart er nektet helt** i api og worker (tom tillatelsesliste): `child_process` (spawn, exec, fork, `spawnSync` og de andre), `worker_threads`,
  og `process.execve` (som erstatter prosessen i stedet for å starte en ny; kun der Node har funksjonen). `inspector.open` er nektet (en åpen
  inspektør er en lytter og en fjernstyring). En flyt som trenger en binær må få en fake-binær eller en OS-sperre først.
  `spawnAllow` finnes kun for vaktenes egne prober-skript (krever `entryPath`) og kan aldri settes for de ekte inngangene.
- **Opprydding og SIGKILL:** `exit`, SIGINT (kode 130) og SIGTERM (kode 143) mot testløperen dreper alle api-/worker-grupper, sender SIGQUIT til
  Postgres-postmasteren (kun når kommandolinjen er vår datamappe) og fjerner datamappen og tmp-mappen; en feilet oppstart rydder selv. Bevist ende-til-ende i
  selvkontrollen (SIGTERM midt i en kjøring med ekte `System`) og mot en ekte `ProcessManager` i vaktene. En SIGKILL av testløperen kan ingen krok fange: api og
  worker dør via `disconnect`-vakten (`exit(143)`), men postmasteren og mappene `jarvis-sys-*` i tmp blir liggende (utsatt: opprydding av gamle mapper via en eierfil).
- **Barnebarn:** vakten mot foreldreløse rammer kun lederen. Prosessstart er nektet, så det skal ikke finnes barnebarn; et som likevel ble startet i en egen
  sesjon (`setsid`) forlater prosessgruppen og overlever både `stop()` og en SIGKILL av testløperen (utsatt, ingen OS-sperre).
- **Pid-gjenbruk og `/proc`:** eierskap til en prosessgruppe er (pid, starttid) fra `/proc/<pid>/stat`, ikke pid alene (`registerGroup`, `ownedGroupAlive`,
  `signalOwnedGroup` i `proc-table.ts`; `stop()`, `killAllSync` og `assertNoOrphans` bruker det). Gjenbruk av pid-en kan ikke fremprovoseres i en test, så vaktene
  setter en forfalsket starttid i stedet; en leder som er borte mens et medlem lever regnes fortsatt som vår gruppe, og en zombie-leder (tilstand Z) som død
  (zombie-lederen er testet i `proc-table.guard.test.ts`). Alt rundt `/proc` er Linux-avhengig: prosessgruppemålingen i XX-01, `tcpSocketsOf`
  og kommandolinjesjekkene kjører ikke på macOS eller Windows.
- **Unix-sokler** slippes kun gjennom under harnessens tmp-mappe (rotmappen settes av `ProcessManager` i preload-parametrene, ikke fra miljøet);
  alt annet, `docker.sock` og abstrakte sokler inkludert, er blokkert. En ekte docker-socket-flyt må ha egen sandkasse.
- **To kjente avvik i hva feilen ser ut som:** HTTP/2-økten rapporterer `connect` rett før `error` (Node pakker en håndtak-løs sokkel), og
  `WebSocket` (undici) kaster årsaken. Matrisen holder derfor HTTP/2 i ett sekund før den regner økten som tilkoblet, og WebSocket-raden krever
  kun «ikke tilkoblet» pluss en logget hendelse.
- **Nærliggende argumentformer er ikke dekket (utsatt til SYS1b, delta-review 2):** klassifiseringen av tilkoblings- og bind-argumenter dekker formene ekte
  biblioteker sender, men ikke alle former Node selv aksepterer (en liste med ekstra egenskaper i stedet for opsjoner, `fd`-verdier som ikke er positive
  heltall, `path`/`handle` sammen med `port`). En slik form slipper forbi egress-hooken, men bare ved bevisst omgåelse (ingen kjent bibliotekkode sender dem).
  Motsatt feil: arvede egenskaper på et opsjonsobjekt kan gi en høylytt FALSK RØD (aldri en falsk grønn) under preloaden. SYS1b skal lukke formene og legge
  dem i egress-matrisen (`test/guard/egress-matrix.guard.test.ts`).
- **Stille-død-kontrollen har ett kappløp (LOW, utsatt):** et krasj helt rett før `stop()` kan tapes hvis forelderens hendelsesløkke er blokkert; flytene kaller
  `startupFailures()` lenge etter, så det har ingen praktisk virkning. Et SIGKILL umiddelbart etterfulgt av `flush()` må vente på `waitForExit` først, slik
  selvkontrollen gjør.
- **Bevis for rene IPv6-former er klassifikasjon, ikke tilkobling (`NOT VERIFIED`):** sandkassen har ikke IPv6-grensesnitt; `::1`, `[::1]`,
  `::ffff:127.x`, og de ubundne formene `::`, `::0`, `0:0:0:0:0:0:0:0`, `::ffff:0.0.0.0` og `::ffff:0:0` er testet som navn-/adresseklassifisering
  (`test/guard/classify.guard.test.ts`; matriseradene L15-L20 kjører de former som kan kjøres på loopback), ikke som en faktisk IPv6-forbindelse
  eller et `udp6`-bind mot et ekte IPv6-grensesnitt.
### Kjente hull (tid)

- **Tidshook (ikke pålitelig ennå):** `Date()` uten `new`, `Intl`, `performance.now`, `process.hrtime`, timere og Postgres `now()` følger ikke tidsflyttet, og
  `clearTimeout` på et intervallhåndtak fjerner ikke registreringen av det lange intervallet (kun `clearInterval` gjør det). Hooken er forberedt og ingen flyt
  bruker den; **tidssprang-tester (signatur-/billettutløp) må ikke stole på den ennå** (SYS1b).
- **Et stille vindu beviser ikke «aldri».** En negativ påstand («ingen modellkall etter en nektet melding») bevises ved å vente på en positiv hendelse (sporet
  `budget_hard_blocked`, at worker-ens drain-løkke har kjørt to nye runder i XX-01) og deretter se at målet er uendret i et stille vindu (`settled()` i CH-02: 1,5 s
  uten endring, poll hvert 100 ms, tak 20 s). En effekt som kommer senere enn vinduet ses ikke, og uten en positiv hendelse å vente på (en melding som avvises
  før noe annet skjer) finnes bare vinduet.
- **Prioritetsgrinden (chat først) er av i CH-02.** Standard i api-et er at bakgrunnsformål (minneuttrekket) venter til det har vært stille i 4 s etter en
  chat-tur, i opptil 90 s (`JARVIS_BACKGROUND_YIELD_QUIET_MS`, `JARVIS_BACKGROUND_YIELD_MAX_MS`). Da avhenger antall modellkall og tidspunktet for en nektet
  meldings feillinje av tid; en tidligere versjon av CH-02 var grønn fordi uttrekkene ikke rakk å kjøre før flyten var slutt (observert da de stille vinduene ble
  lengre). CH-02 setter `JARVIS_BACKGROUND_YIELD_MAX_MS=0` (står i `flagsOn`), så uttrekket kommer rett etter svaret og vinduene ser det. **Standardoppførselen
  (grinden på) er ikke bevist av noen flyt.**
- **En nektet melding gir en feillinje (observasjon, ikke endret her).** Når budsjettvakten nekter en melding, nektes også minneuttrekket for den, og api-ets
  fire-and-forget-løkke logger det som `conversation_memory_ingest_failed` på stderr. CH-02 viser linjen (hardgrense og godkjenningsnivå) før den tillates med
  `system.allowStderr` på nøyaktig den feilteksten. Om en forventet budsjettnektelse bør logges som feil er en produksjonsbeslutning utenfor SYS1a.

### Kjente hull (kryss-tenant)

`isolationReport` leser hver tabell med `tenant_id` og RLS PÅ som runtime-rollen (199 tabeller da SYS1a ble skrevet) med RLS-konteksten satt til hver tenant,
men en tom tabell beviser ingenting. Rapporten har derfor tre lister: `checked` (kontrollert), `proven` (HVER tenant ser minst én egen rad og ingen fremmede: bevist i begge
retninger med ekte data på alle sider) og `blind` (kontrollert, men ikke bevist: tom for minst en tenant, rader proben ikke ser (f.eks. RESTRICTIVE
minnerom-policyen på `memory_episodes`/`memory_vectors`), færre enn to tenanter eller et brudd). De er disjunkte og gir til sammen `checked`.

- I CH-01 er **9 av 199** tabeller `proven`; de øvrige 190 er `blind` (ingen flyt skriver i dem for begge tenantene). «Ingen brudd» gjelder altså bare disse ni
  tabellene med ekte data, ikke alle 199.
- En flyt som påstår å isolere en tabell MÅ skrive rader for begge tenantene i den og forvente at tabellen står i `proven` (CH-01: `audit_events`, `messages`;
  CH-02: `audit_events`, `messages`, `cost_events`). Selvkontrollen viser at en tabell med rader for kun én tenant (`devices`, `device_enrollment_tickets`) og en tabell
  med en bevisst åpen policy (`memory_spaces`) havner i `blind`.

### Kjente hull (miljø og avhengigheter)

- **`OwnerDevice` importerer testhjelp fra en annen pakke:** `apps/api/test/support/grant-client.ts` (signeringen av enhetsutfordringen). Endrer api-pakken
  det grensesnittet, brekker harnessen; eieren av den filen må vite at harnessen bruker den.
- **Baseline kjører `JARVIS_ENV=dev`** (compose-standarden er også dev). Produksjonsmodus er ikke dekket; blant annet seeder api-et en dev-klient kun utenfor
  produksjon. `System.addTenant()` oppretter tenanter og personer med admin-SQL, ikke gjennom innrulleringsflyten.
- **`--no-warnings` (`NODE_FLAGS`) skjuler alle Node-advarsler i api og worker**, også sikkerhetsrelevante; det trengs for å skjule meldingen om eksperimentell
  typestripping. Prosessadvarsler er derfor ikke synlige i loggene.
- **`PROBE_HOSTS`** (`192.0.2.250`, `sys-preload-selftest.invalid`) er selvtestens egne mål og telles ikke i `world.unexpectedEgress()`; de er fortsatt blokkert
  og logget (`probe:true`).
- **`PATH`** til api og worker arves fra testløperen (inkludert `node_modules/.bin`); prosessstart er nektet, så det har ingen virkning, men det er ikke
  tomt slik barneprosessenes `PATH` er.
- **Ingen CI-kobling:** `pnpm test:system` kjøres ikke av standard-suiten eller CI. En WP som legger til eller endrer en rute i `server.ts` flytter rutetallene
  i `routes.guard` (standard-suiten feiler og sier hva som skal oppdateres), men XX-01-sweepen kjører først når noen kjører `pnpm test:system`; noen må eie den
  kjøringen.

### Kjente hull (utvidelse: SYS1b)

- `profile.ts` kjenner kun tjenestene api, worker og migrate (`ServiceName`); profilen `voice` finnes ikke (`profile_missing`). En ny tjeneste
  (voice-gateway, browser-gateway) trenger en ny `ServiceName`, en oppføring i `SERVICE_ENV` og en spawn-vei i `ProcessManager`; flytradene for dem står
  `planned` i `config/system/flows.json` til flyten finnes (ratchetene i `flows.guard.test.ts` pinner det).
- SYS1a hadde kun to fakes (modell og Telegram), SYS2a la til Google og GitHub, WP-MC7b la til Stripe (kun refusjonsveien), WP-SYS5 la til Slack og Twilio (kun meldinger) og Google Contacts-listing; resten av `world/hosts.ts` står som «uten fake» (ratchet `UNFAKED_HOSTS_MAX`). Klokkehooken flytter ikke Postgres.
- Ikke gjort her og utsatt: sperre på OS-nivå (se over), tidshook som flytter Postgres, og opprydding av gamle `jarvis-sys-*`-mapper etter en SIGKILL.
- **Flytfilvakten er navnebasert (utsatt, delta-review 2):** `flow-file-rules.ts` feller de vanlige formene (tidlig eller betinget retur, `try`, hjelper,
  `afterAll`, to `describe`-blokker, kommentar eller streng i stedet for kall), men ikke en bevisst indirekte bruk av `flow` (alias, destrukturering, `bind`,
  `flow["step"]`) og heller ikke setninger ETTER sluttkontrollen i samme steg; `allowProcessExit` og `allowStderr` er ikke statisk begrenset. Alt krever bevisst
  omgåelse. SYS1b: flagg enhver bruk av `flow` utenom `flow.<metode>(...)`-setninger og krev at de to kontrollsetningene er de to siste i siste steg.
- **To testhull (utsatt):** env-kontrollen på `perAttempt` i `ProcessManager` og port-rotasjonen i `startApi` etter en feilet oppstart har ingen test (det
  siste krever en ekte portkollisjon eller en injiserbar portvelger).

### Kjente hull (SYS2a: kjerneflyter)

CH-03, CH-07, PO-02, PO-05 og EV-02 er `tested` (hver grønn tre ganger på rad). MC-04 (WP-MC7b) er `tested`: signert godkjenning v2 gjennom ekte api-prosesser i `enforce` (se
`docs/runbooks/WPMC7_AUTHORITY_V2.md` §7.1). PO-01 ble `tested` i WP-SYS7 (se «Kjente hull (SYS7: policy-flyter)»): inngangen for signerte godkjenningsobjekter til klasse D finnes bare med
`JARVIS_MC_AUTHORITY_V2=enforce`, så raden beviser signaturveien med flagget og viser hva som skjer uten det.

- **Daglige jobber og klokkeslett.** Api-et har rundt 28 `DailyScheduler`-jobber som tar igjen dagens kjøringer ved første tikk, 60 s etter oppstart. En flyt som varer lenger enn ett minutt
  får da støy som avhenger av klokkeslettet (stderr og utgående kall). CH-07, EV-02 og PO-05 kaller derfor `settleDailySchedulers(system.db.adminPool)` før `startApi()` (rader i `scheduler_state` markert
  ferdige i dag, navnene leses fra api-kildene) og avslutter med `unsettledSchedulerRows`; en ny flyt som starter api-et MÅ gjøre det samme, uansett hvor rask den er (PO-05 var tidligere avhengig av å bli ferdig før
  det første tikket og feilet når den ble 24-35 s tregere enn normalt; med settle består den også med 35 s kunstig forsinkelse). Det dekker ikke hva jobbene gjør når de faktisk kjører.
  Markeringen skjuler også: `settleDailySchedulers` markerer HVER `new DailyScheduler(pool, "navn"` i api-kildene uten å se hva jobben gjør, så en ny daglig jobb som leser eller skriver selvendringens tabeller kjører
  aldri i EV-02, og tellingene ville ikke sett den. Det er kodeskanneren (under) som dekker det, ikke flyten.
- **Lange flyter.** En worker som dør midt i en jobb gjenopptas først når leasen (60 s) er utløpt, så CH-07 tar ca. to minutter og EV-02 venter bevisst til api-et har vært oppe i 80 s. Kjør dem én om gangen.
  CH-07 viser ventetiden (andre claim kommer strengt etter at leasen utløp, målt mot databaseklokken, og det går minst 55 s fra første claim til ferdig) og at api-et ikke eier køen (en ny jobb ligger urørt i 10 s
  mens workeren er død, og den nye workeren tar den før den gamle jobben). Det siste er et vindu (§7, «Kjente hull (tid)»), ikke et bevis for at api-et aldri tar en jobb.
- **CH-07: verktøylisten er låst, lagene bak den er det ikke.** Flyten låser den nøyaktige listen modellen får i en bakgrunnsjobb (13 verktøy, bare lesing) og viser at en forespørsel mot et annet repo stoppes før
  noe forlater systemet. Lagene bak listen (flatefilteret i `filterMeshToolsForJob`, og jobbkontrakten i Tool Gateway som workeren slår på ved å gi executoren `jobContract`) er forsvar i dybden en flyt ikke kan se:
  workerens verktøysett er allerede bygget fra bakgrunnsflatens tildeling, og modellen kan bare be om verktøy den ble tilbudt. De er enhetstestet i `modules/tool-gateway/test`; at worker-prosessen faktisk gir
  executoren jobbkontrakten er ikke bevist av noen kjørende flyt, og ingen kildevakt låser akkurat det valget (kildevakten for executor-bygget låser bare formen).
- **CH-03 isolerer ikke taint som årsak.** Når eieren ber om en handling, får modellen skrive-verktøyet `calendar.create_event`, og kallet gir en ventende bekreftelse. Handlingsnivået krever bekreftelsen
  uansett; taint fra den ubetrodde e-posten og fra samtalens tidligere lesinger (`history_taint:<verktøy>`) står på den ved siden av `owner_action_tier` (alle er assertet), men flyten har ikke et skrive-verktøy der taint alene gir bekreftelsen. En feil som bare slår av
  taint-kravet overlever derfor flyten. Regelen (`requiresConfirmationWhenTainted`) er enhetstestet i `apps/api/test`.
- **Postgres-statistikk er forsinket.** EV-02 bruker `pg_stat_user_tables` som uavhengig vitne til at ingen prosess har lest eller skrevet selvendringens tabell. Tellerne flushes lazily (en ledig
  tilkobling opptil ca. 10 s), så flyten venter 12 s før siste lesing og viser at instrumentet virker med en egen kontrolllesing (`pg_stat_force_next_flush()`). En effekt som kommer senere ses ikke.
- **Kodeskanneren er en tekstskanning** (`frozen.ts`): den finner import, konstruksjon, verktøyregistrering og handlernøkler (og, utenfor selvendringsmodulen, enhver omtale av forespørselstabellen og skriving til
  endringsregisteret; å LESE endringsregisteret er lovlig og flagges ikke; ett smalt unntak: slettingen tømmer fritekstsammendraget til en slettet person og navngir tabellen i slettekatalogen, kun de to literalene i de to filene), men ikke en kodevei bygget av biter eller via `eval`. EV-02 starter heller ikke api-et med alle flagg på (profilen `full` finnes ikke ennå);
  at ingen flaggkombinasjon åpner funksjonen er sluttet fra skanningen.
  Den finner heller ikke: en spesifikator eller verktøy-id som ikke står som én enkel streng-literal (sammensatt, mal-streng, `const`, nøkkel i anførselstegn), konstruksjon via et namespace-medlem eller en omdøpt
  destrukturering etter en import som ikke er literal, en handlernøkkel som ikke er en enkel egenskap eller som står utenfor `apps/`, og filer i mapper som heter `test`, `build`, `dist`, `generated` eller `fixtures`
  eller med endelsene `.cjs`, `.cts` og `.jsx`. Det skanneren finner og ikke finner i dag er låst i `modules/system/test/guard/frozen.guard.test.ts` (14 former finnes, 10 finnes ikke); listen og skanneren endres sammen.
- **PO-05 beviser infra-modus kun i api-et.** Kill switch er bevist i både api og worker (jobben i flukt nektes; jobben i køen tas ikke før gjenåpningen), men `/infra/pause` og degrade er bare bevist mot api-prosessen: en executive-jobb tilbyr
  aldri infra-verktøy, og en coding-jobb krever Docker, så worker-siden lar seg ikke kjøre hermetisk. Ledningen i `worker-main.ts` (lageret bygges fra den delte tabellen, og verktøyene gates mot det) er i stedet
  låst av en kildevakt, `apps/api/test/wpsys2a-worker-infra-wiring.test.ts`. Den beviser formen i koden, ikke at en kjørende worker faktisk nekter et infra-kall; raden har en `note` om det i `config/system/flows.json`.
- **PO-02: tre forhold er `NOT_PROVEN_HERMETIC` (flytbeviset er `DEFERRED`).** Hvert av dem er likevel pinnet av en test utenfor flyten.
  (1) At step-up krever en signert enhetsøkt vises ikke av flyten: enhetsbevist autorisasjon utsteder bare signerte grants, så flyten har ingen annen inngang å prøve med (kravet er enhetstestet i `apps/api/test/part3-step-up.test.ts`).
  (2) Kanalbindingen i innrullingstjenesten utøves ikke av flyten (ledningen fra flaggverdien i `main.ts` er pinnet av `apps/api/test/wps1-stepup-gate-wiring.test.ts`).
  (3) Kanalbindingen for org-økter er flaggstyrt (`JARVIS_MC_ORG_SESSIONS`, av i flyten) og enhetstestet i `modules/core/test`, og ledningen er pinnet av `apps/api/test/wpmc3-startup-wiring.test.ts`.
- **Skyruta for verktøyturer, `cost_events` og trace er ikke dekket.** CH-03, CH-07 og PO-05 setter `JARVIS_TOOL_TURN_MODEL=off`: standardruta for en verktøytur er en skymodell uten fake, så den kjøres ikke, bare den lokale
  ruta. Ingen av de fem kjerneflytene leser `cost_events` eller trace (CH-02 leser dem for en vanlig modellsamtale, CH-01 trace for hurtigbanen), så kostnadsføringen og sporingen av en verktøytur er ikke vist.
- **EV-02 viser ikke eierens egne coding-jobber.** En coding-jobb eieren selv starter mot repoet (git-kall og pull request) ligger utenfor det flyten viser; EV-02 viser bare at selvendring ikke har noen kodevei.
- **Fakenes `Authorization`-verdi er maskert (`<masked>`).** FakeWorld skjuler `authorization`, `proxy-authorization`, `x-api-key`, `x-goog-api-key`, `cookie`, `api-key` og `x-subscription-token` før en fake ser dem. Fakene for Home Assistant (`expectToken`),
  Brave (`expectKey`) og Google (`expectOAuth`: et access token faken selv har utstedt) kan i tillegg sette en forventet verdi: FakeWorld sammenligner den råe headeren før maskering, svarer 401 ved feil og logger `<rejected>`. Alle andre fakes, og disse uten forventning, krever bare at headeren ER til stede.
- **Hva fakene ikke dekker (`NOT VERIFIED`).** Google: Gmail-spørringen (`q`) tolkes ikke, `metadataHeaders` filtreres ikke, sidetokener er fakens egne, og feilkoder og fornyelse av OAuth-token er ikke modellert.
  GitHub: `page`, rate-limit-headere, betingede svar (304) og 422 er ikke modellert, og feilkroppene for 401, 403 og 404 er ikke bekreftet mot dokumentasjonen. Modellens verktøykall følger transportens eget format,
  ikke en ekte lokal modell.

### Kjente hull (SYS3a: identitetsflyter)

MC-01, MC-02 og MC-03 er `tested` (hver grønn tre ganger på rad). Flytene ligger i `test/flows/identity/`. MC-04 ble `tested` i WP-MC7b, som la til produksjonsinngangen for signerte godkjenningsobjekter
(se «Kjente hull (SYS2a: kjerneflyter)» over). MC-05 står `planned`: de ekte prosessene mangler en inngang flyten trenger (en kilde til maskinidentiteter for org-hvelvet, `BLOCKED_EXTERNAL` i
`docs/runbooks/WPMC5B_VAULT_V2.md`), og raden kan ikke settes `tested` uten en produksjonsendring i en egen pakke.

- **MC-01** beviser binding ved utstedelse, tilbakekall og rotasjon; grensen for gjenbruk av et grant står i D-131.
- **MC-02** bruker de ekte CLI-ene for å opprette organisasjoner og endre tilstand. Medlemskap legges inn med admin-SQL (det finnes ingen CLI for å legge til et medlem). Skriveporten for en
  suspendert organisasjon kjøres i api-prosessen; workerens ledning til den er bare vist i oppstartslogg og kildetekstvakt (bakgrunnsjobber har kun lese-verktøy).
- **MC-03** kjører `observe` og `enforce` som to api-prosesser mot samme database, ikke som en omstart med nytt flagg. Flyten dekker ikke signering av klasse D-godkjenninger
  (lukket bak `JARVIS_MC_AUTHORITY_V2=enforce` siden MC-7, D-517; se `docs/runbooks/WPMC4A_DEVICE_TRUST.md`) og ikke posture-evidens (ingen api-rute tar den imot).
- **Harness:** `runAdminCli` (ekte eier-CLI-er) og `allowRefusedCli` (en eier-CLI som med vilje avvises; virker kun på engangsprosessene av tjenesten `migrate`, aldri på api eller worker, og er selvtestet).

### Kjente hull (SYS5: kommunikasjonsflyter)

CO-01, CO-02, CO-04 og CO-05 er `tested` (hver grønn tre ganger på rad). CO-03 og CO-07 står `planned` med delbevis (`partialProof`): flytfilene kjører og beviser den koblede delen, men radtittelen dekker mer (under).
Flytene ligger i `test/flows/comms/`. CO-06 står `planned`: samtaler (`start_call`, klasse D) er koblet, men eierflaten har ingen forhåndsvisning av
samtaler, transkript er ikke bygget og samtaler gir intet CRM-notat. Det trengs en egen pakke med en produksjonsendring før raden kan settes `tested`.

- **Klokka.** CO-02, CO-05 og CO-07 fyrer intervallene med `proc.fireIntervals` og daterer rader bakover i databasen (Postgres-klokken flyttes ikke). Klokkeslettet for briefen (07:00), timerperiodene og sommertid er ikke bevist.
- **CO-02** beviser levering, gjenforsøk og ingen duplikat etter omstart for briefen; innholdet er bare sjekket for oppgavekilden.
- **CO-03** beviser den deklarative kunnskapskilden. Jobbtypen for enkeltstående e-postinntak har ingen produsent.
- **CO-05:** flyten lager leverandørsignaturene selv (ingen leverandør-fake for inngående trafikk). Varselet går via svarsveipet og oppfølgingsvarselet, begge av som standard; det finnes intet umiddelbart varsel.
- **CO-07:** møter gir forslag og oppfølginger, ikke minne. Lydtranskripsjon er ikke koblet.
- **Fakene** (Slack, Twilio, Contacts-listing) følger adapternes egen transport og er `NOT VERIFIED` mot leverandørenes dokumentasjon.

### Kjente hull (SYS4: minne- og kunnskapsflyter)

ME-01, ME-03, ME-04, ME-05 og ME-06 er `tested` (hver grønn minst tre ganger på rad). ME-02 og KN-01 står `planned` med delbevis (`partialProof`): flytfilene kjører og beviser den
koblede delen, men radtittelen dekker mer (ME-02: se «Kjente hull (SYS9: hjemmekritisk og ubetrodd innhold)»; KN-01: påstandsskriving har ingen nåbar vei). Flytene ligger i `test/flows/memory/`.

- **Gjenoppretting (ME-05)** bruker ekte `pg_dump`/`pg_restore` (verten må ha `postgresql-client`, hovedversjon 16 eller nyere), den ekte `migrate`-inngangen og eier-CLI-en `modules/watchdog/scripts/reapply-erasures.ts`,
  startet av harnessen. Etter en `pg_dump`-gjenoppretting til en ny database stopper `migrate` til slettingene er gjenanvendt (et EGET eierskritt, `docs/DATA_ERASURE.md` §8). Gjenoppretting over samme database, en fysisk
  kopi og en dump fra før migrasjon 317 oppdages ikke. Compose-rekkefølgen, den logiske restoren (`BackupService`, modultester) og NAS-kopien kjøres ikke her (`NOT VERIFIED` på NAS).

- **Ingen klokke-fake (ME-04).** Tidssprang er simulert: rader tilbakedateres, en vektor fjernes og dagens jobbrader slettes, så jobbene kjører ved neste tikk (klokkeslett 0). Flyten tar ca. to
  minutter. Klokkeslettene i drift, sommertid og en annen oppbevaringsfrist enn standarden (60 dager) er ikke bevist.
- **Modellen og embeddingen er lokale erstatninger.** Uttrekk, sammendrag og verktøykall er skriptet, og embeddingen er den lokale hash-embedderen: kvaliteten på ekte uttrekk, sammendrag og
  semantisk søk bevises ikke.
- **Kanalregelen** er vist for web, tale og Telegram (ME-06 viser også at tale og Telegram ikke kan godkjenne et minneforslag). Desktop, mobil og api-kanalen deler listen i kontrakten og dekkes av modultester, ikke av flytene.
- **Skyverktøyruten er av i ME-03.** Verktøyturer går til skymodellen som standard, men ME-03 setter `JARVIS_TOOL_TURN_MODEL=off` (også ME-02, ME-06 og KN-01): at beskyttet innhold holdes unna sky
  på verktøyruten er ikke bevist av disse flytene.
- **To lag, ett bevis.** Nivået på det som læres i en helsetur settes både av turen og av minneteksten selv: en feil i bare ett av lagene gir fortsatt riktig resultat her. Lagene er enhetstestet hver for seg.
- **Google-fakens Drive** modellerer lesing (listing med to `q`-former, eksport og `alt=media`) og, kun for filer merket `editable` (PO-03), metadata-oppslag og navnebytte; annen skriving og deling er
  umodellert (uventet egress). `NOT VERIFIED` mot dokumentasjonen.

### Kjente hull (SYS7: policy-flyter)

PO-01, PO-03, PO-04 og PO-06 er `tested` (hver grønn tre ganger på rad). PO-07 står `planned` med delbevis (`partialProof`): flytfilen kjører og beviser den koblede delen, men radtittelen dekker mer (under).
Flytene ligger i `test/flows/policy/`.

- **PO-01.** Signerte godkjenningsobjekter har bare en inngang med `JARVIS_MC_AUTHORITY_V2=enforce`. Uten flagget avvises en ikke-suveren uten vei videre, og suveren eier utfører uten godkjenning (D-41).
- **PO-03.** Bevist med `drive.rename` bedt om i chatten, i `observe` og `enforce`. De øvrige klasse C-adapterne har ingen prosess-flyt.
- **PO-04.** Verktøyportens `idempotency_key_required` har ingen HTTP-flate (ruten avviser før gatewayen). Sveipets alder er simulert ved å datere raden tilbake (ingen klokke-fake), og utfallet
  `not_executed` er ikke dekket.
- **PO-06.** Død policy-journal endrer ikke utfall og etterfylles. Død revisjonsjournal avviser hvert kall før verktøyet (identitetsoppslaget revideres). Feil som bare rammer etterføringen av en utført
  handling er vist (WP-SECFIX25) for lesing, klasse B uten kallers nøkkel og nøstede klasse C- og D-kall; nøklede kall og klasse C/D-pipelinene bevises mot ekte Postgres i `modules/tool-gateway/test`.
- **PO-07.** En autonomi-binding har ingen produktvei: `situations` er ikke på modellflaten, det finnes ingen rute, og executive videresender bare tilbakekallingen. Flyten legger bindingene og
  situasjonene i stadiet `suggest` inn som databaseadministrator (`suggest` nås ellers bare fra hjemmesignaler og de daglige sveipene). Tilbakekalling gjelder kallerens eget minnerom.
- **Fakene** er utvidet med Drive-navnebytte (Google) og et tilbakeholdt svar (Slack); begge er `NOT VERIFIED` mot leverandørenes dokumentasjon.

### Kjente hull (SYS9: hjemmekritisk og ubetrodd innhold)

ME-02 og PE-01 står `planned` med delbevis (`partialProof`). ME-02 ligger i `test/flows/memory/`, PE-01 i `test/flows/personal/`.

- **PE-01.** Lås, alarm og port går gjennom forhåndsvisning, klasse D med step-up, readback og avstemming mot Home Assistant-faken. Bil har ingen valgt leverandør (D-64-porten) og feiler lukket: den
  delen av raden er ikke bevist. De gamle `home-assistant`-handlingene `lock_set`/`alarm_set` krever step-up (D-534 b); ingen produksjonsinngang når dem, så det er bevist ved verktøyporten (enhetstest)
  og register-vakten, ikke i flyten.
- **ME-02.** E-post (kropp og tekstvedlegg), websøk og innlimt tekst blir ubetrodde data eller karantene i uttrekket. Når modellen selv foreslår innholdet som minne (`suggest_memory`), er karantene vist for vedlegg, websøk og innlimt
  e-post. Innlimt innhold regnes ikke som eierens ord: turen starter ubetrodd, søk med den teksten venter på bekreftelse, og eierens egne ord utenfor det innlimte virker (WP-SECFIX30, `docs/runbooks/WPSECFIX30_INNLIMT_INNHOLD.md`).
  Ikke vist: at instrukstekst aldri gir noe verktøykall i det hele tatt (bare at skriving stopper på bekreftelse og at lås- og alarmverktøy ikke finnes for modellen), webinnhold hentet via browser-gateway (browser er ikke på
  modellflaten) og innlimt tekst uten formkjennetegn. WP-SECFIX29: etter et ubetrodd websøk går et nytt søk bare med eierens egne ord, og annen tekst venter på bekreftelse (`docs/runbooks/WPSECFIX29_OPPSLAG_HOS_TREDJEPART.md`).
- **Fakene** (Home Assistant, Brave, Gmail-vedlegg) følger adapternes egen transport; Brave-faken og vedleggene er `NOT VERIFIED` mot leverandørenes dokumentasjon.

### Kjente hull (SYSXX: full-profilen)

XX-02 (full boot), XX-03 (kryss-tenant i full) og XX-04 (tilbakerulling) står `planned` med delbevis: de kjører migrering, api og worker mot
FakeWorld og embedded Postgres. Ikke bevist:

- **Tale- og nettlesergatewayen** startes ikke (harnessen kan bare starte api, worker og migrering), så verken boot, kryss-tenant eller
  tilbakerulling er prøvd for dem. Flaggene registeret gir `waiver` slås aldri på i noen flyt.
- **Hvelvet** kjøres kun i `observe` i `full` (ingen kilde til maskinidentiteter hermetisk), og uten Ollama brukes den lokale hash-embeddingen.
- **XX-03** prøver api-rutene (`test/support/tenant-probes.ts`; `tenant-probes.guard` krever en sonde for hver ny rute) og lesende chat-verktøy i
  chat-kanalen. Tale, nettleser og Telegram er ikke prøvd kryss-tenant, og rutene i `NOT_TENANT_PROBED` har ingen grant-identitet å prøve med.
- **XX-04** definerer tilbakerulling etter flaggregisteret (`withoutFlags`): flagg tas ut, tilkoblinger og nøkler står igjen; deretter startes
  det også helt uten dem. Nedgradering av selve koden (eldre image mot nyere skjema) er ikke prøvd.
- **Ruteutledningen** i `test/support/full-flow.ts` legger til stiliteraler under delegerte prefikser, fordi trekkeren alene ikke leser alle
  delegerte ruter.
- **Tid:** api-ets rategrenser holder en referanse til `Date.now` fra oppstart. En flyt som flytter klokken og sender flere forespørsler bruker
  `earlyClock: true` (forskyvningen lastes før applikasjonen) eller starter api-et på nytt etter tidsflyttet.
- **Dato:** `runtime.jobsDay` (Oslo-datoen da full-kjøretiden ble satt opp) er ukesbriefens ukedag. `runDailyJobs` kjører de daglige jobbene kl. 23 den
  datoen (er klokken alt forbi, med en gang), men fra 23:50 og etter et døgnskifte samme ukedag en uke senere (`jobsRunDay`): klokken skrus aldri bakover til en dato Postgres har passert (da
  ser hendelsesprodusentene jobbradene som ikke fullført og skriver hendelser midt i XX-03). Org-tenanten er ikke suveren (Q-54), så briefen hoppes bevisst
  over; levering til en suveren tenant dekkes av `modules/business/test/sysfix-weekly-brief-sovereignty.test.ts`, ikke av flytene. Postgres-klokken flyttes
  ikke, og en hel flyt med flyttet kalender (f.eks. etter nyttår) er ikke prøvd.
- **Strukturerte modellkall:** kunnskapssynken går av seg selv ca. 20 s etter at workeren starter, og entitetspasset er et strukturert kall som spiser
  neste manussteg. En flyt som setter opp `scriptStructured` for minneuttrekket venter den ut først (`firstKnowledgeSync` i `test/support/full-flow.ts`).
- **XX-03 og eierhandlinger:** `/infra/pause|degrade|resume` er bundet til personen, ikke tenanten (D-438; eiersjekken fra D-164): eieren får utføre dem
  også fra bedriftstenanten; en annen person nektes. `/recovery/*` prøves alltid sist, fordi en egen forespørsel nedgraderer avsenderens enheter.

### Kjente hull (SYS10: driftsflyter)

OP-01, OP-02, OP-03, OP-05 og OP-07 er `tested`; OP-04 og OP-06 står `planned` med delbevis (`partialProof`). Flytene ligger i `test/flows/ops/`. OP-14 og OP-15 (byggeporter) dekkes av tester under `ops/`, ikke her. OP-08 (backup-katalog) og OP-09 (off-site-retensjon) er `planned` uten flytfil: dekket av `ops/backup/test/wpops2b-*` og `modules/core/test/wpops2b-lifecycle-e2e.test.ts`.

- **OP-01 og OP-02** bruker ekte `pg_dump`, `pg_restore` og `age` (verten må ha dem). Gjenopprettingen går til en ny database på samme Postgres-server: ny vert eller klynge (globale roller), compose-rekkefølgen, NAS, cron og en ekte off-site-leverandør er ikke prøvd.
- **OP-03** setter `cost_events` direkte; det finnes ingen klokke-fake eller ekstern monitor, og heartbeat-mottakeren er en fake.
- **OP-04:** standard-seed lager bare eierens personlige rom, mens produsentene skriver i virksomhetsrommet; drift må opprette raden før `/incidents/*` kan brukes (`WPUI1_OWNER_UI.md` §4 trinn 5). Docker-utførelsen er ikke bevist (harnessen nekter prosesstart).
- **OP-05:** den ekte vertstjenesten (`ops/job-runner`) kjører som egen prosess under harnessens rotmappe (`test/support/host-runner.ts`), fordi preloaden bare slipper Unix-sockets derfra; api og worker får fortsatt ikke starte prosesser. Docker-daemonen (riggens fake kjører kommandoene uten isolasjon), `claude`-CLI-en og GitHub-API-et er testdobler. Isolasjonen dekkes av `ops/job-runner/acceptance.sh` på verten.
- **OP-06 og OP-07:** databasefeilen under drift simuleres ved at rollen mister `LOGIN`, og compose-helsesjekker kjøres ikke; selvdiagnosen går den raske banen uten språkmodell, så verktøyturen via modell er ikke dekket.
- **OP-06, «DB nede gir helse-modus» er ikke oppfylt:** helse-modus betyr api UTEN databasekonfig. Med konfig og død base ved oppstart avslutter api-et med kode 1 (fail-closed, compose starter det på nytt). Å falle tilbake til helse-modus ville svart 200 på `/health` og aldri koblet til igjen.
- **OP-06, feiltekst i `/health` og `/ready`:** api-et viser driverens feiltekst etter redaksjon av hemmeligheter. Ved avvist innlogging står verken vert eller port der, men ved `ECONNREFUSED` står vert:port i svaret, og feil fra Postgres kan nevne rollenavnet.
- **Fakene** (heartbeat, GitHub Actions, commits og PR-opprettelse) følger adapternes egen transport og er `NOT VERIFIED` mot leverandørenes dokumentasjon.

### Kjente hull (ruter)

Rutetabellen (`test/fixtures/baseline-routes.json`, 84 ruter) har tre lag, og ingen av dem er total alene:

1. **Trekkeren** (`extractRouteLiterals`, `src/routes.ts`) leser `url.pathname === "<literal>"`/konstant med metoden på samme linje, komms-webhook-kartet og
   ÉN prøve per delegert rutemodul (vision, situation-signals, oidc, tool-ledger, personal; den sjette, minnedata-modulen fra H3, er dormant bak sitt
   flagg og har ingen egen prøve, men dekkes av literal-sweepen under). Andre stiler gir uendret utdata, ikke en feil.
2. **Hurtigvakten** (`routes.guard.test.ts`, standard-suiten): trekkeren mot den ekte `server.ts` må gi nøyaktig fixturens ruter, og antall forekomster av
   `pathname`, `req.url` og `COMMS_WEBHOOK_ROUTES` i `server.ts` er pinnet. Gjør du en bevisst ruteendring flytter tallene seg og vakten forteller hva som
   skal oppdateres (fixture og tall). Stilvariantene vakten er prøvd mot (switch, alias, `endsWith`, tabell, regex, `req.url`, `Map.set`, ...) står i testen.
3. **Literal-sweepen** (XX-01): ALLE sti-lignende strengliteraler i ALLE api-kilder (rekursivt) som ikke står i fixturen sonderes med GET og POST uten
   identitet og MÅ gi 404 `not_found`. Sweepen tar også rutene i delegerte moduler, men i baseline er alle seks modulene umonterte, så en ny rute der er
   usynlig (og ufarlig) før en flyt slår modulens flagg på. Den ser ikke stier med parameter i teksten (`/x/${id}`), stier bygget av biter, regex-ruter,
   andre metoder enn GET/POST, og flagg-AV-ruter bak et flagg et senere flagg-PÅ-oppsett slår på (de må ha sin egen sweep i flyten som slår flagget på).

### Kjente hull (containment)

`pnpm check:containment` (`ops/security/check-containment.mjs`, med test i `ops/security/test/`) feiler hvis harnessen eller preloaden nevnes (`sys-preload`,
`@jarvis/system`, `modules/system`, relative `../../system/src/...`) eller en preload lastes via `NODE_OPTIONS` (`--import`, `--require`, `-r`, `--loader`,
`--experimental-loader`) på produksjonsflaten. **Flaten er HELE treet** (en tillatelsesliste snudd til en unntaksliste): hver tekstfil, også nye
toppmapper, rotfiler, `apps/*/Dockerfile`, `.npmrc`, `.devcontainer/`, `.husky/`, `docker/`, `deploy/`, `tools/`, `config/` og md/py/toml-filer under `ops/`.
Linjefortsettelser (`\`-linjeskift, brettet YAML) slås sammen før matching. Hver flate har en test med plantet referanse.
Unntakene er korte og eksakte: katalogene `docs/`, `modules/system/` og nøstede worktrees (`.claude/worktrees/`); byggeutdata og avhengigheter
(`node_modules`, `dist`, `.next`, `.turbo`, `.git`, `.pnpm-store`, `coverage`); binærfiler og låsfiler; og eksakte filer som MÅ nevne harnessen:
preloaden selv, selve vakten og testen dens (`HARNESS_AWARE_FILES`), samt tretten filer (`HARNESS_CONFIG_FILES`; de sjekkes fortsatt for en preload i
`NODE_OPTIONS`); SYS1a la inn ni: fire som kun navngir pakken i en lint-/vitest-/program-indeksoppføring (`eslint.config.mjs`, `vitest.config.ts`, `vitest.system.config.ts`,
`config/program/components/sys.flows.json`) og fem repoomfattende kildevakter og fikstur som fester harnessens eksakte unntak og derfor må navngi den:
`wpmc13a-structure-guard` (tre eksakte treff: to beregnede dynamiske `import()` og én `node:module`-import i harnessen, sammenlignet som lik liste slik at et
nytt treff feiler), `d396-fake-export-guard` (den ene falske verdenen `FakeWorld`), `wpmc4a-fix1-surfaces` (rollen `HARNESS` for `owner-device.ts`, som ikke kaller
noen nøkkelprimitiv), `secret-sink-baseline.json` (skrivestedene i `system-db.ts`: én syntetisk tenant i en kastbar Postgres, og i `scheduler.ts`: en ferdig rad per daglig jobb i `scheduler_state`, begge klassifisert `safe`) og `d423-runtime-deps-guard` (de to
festede test-only-importene `embedded-postgres` og `vitest`, og at harnesspakken er privat og uten avhengige). MC8b og SECFIX2 la inn tre til (D-528 og D-546): `mc8b-cache-scan.ts` og `mc8b-cache-register.test.ts` (cache-skanneren og testen som låser den eksakte listen `TEST_ONLY_PACKAGES` over testpakker skanneren ikke teller som produksjonskode; listen nevner `modules/system`) og `secfix2-client-guard.test.ts` (vakten over hvilke filer som får kalle `/devices/challenge`; den nevner harnessens enhetshjelper). EX0b la til én: `modules/expert-registry/test/importgraph.test.ts` (den eksakte unntakslisten for beregnede lastinger i harnessen). Ikke fanget: referanser bygget av biter
(`"@jarvis/" + "system"`), indirekte `NODE_OPTIONS` via en variabel (`NODE_OPTIONS="$OPTS"`), og en annen preload enn harnessens
(`node --import ./annen.mjs` i en CMD) som ikke står i en `NODE_OPTIONS`-verdi. Delta-review 2 fant i tillegg (utsatt til SYS1b): symlenker leses ikke
(en lenke til en fil som nevner harnessen slipper forbi), byggemappene over hoppes over på ALLE nivåer og ikke bare på pakkerot, og treet leses fra
arbeidsmappen i stedet for fra `git ls-files` (en lokal, usporet fil som nevner harnessen feller kontrollen lokalt; CI på et rent uttrekk er upåvirket).

- **Harnessen følger med i produksjonsbildene (utsatt):** `modules/system` kopieres inn i alle tre bildene (`COPY modules ./modules` i api-, browser-gateway- og
  voice-gateway-Dockerfilene), og `.dockerignore` utelater det ikke. Det er døde filer (preload, probe-skript, tester) og ingen nye kjøretidspakker, men
  preloaden ligger i bildet. Anbefalt for en egen pakke: utelat `modules/system/src` og `modules/system/test` i `.dockerignore` og behold `package.json`, så
  `--frozen-lockfile` stemmer. Docker-bygg er ikke kjørt her (ingen daemon).

**Status:** grønn her betyr `CODE_FIXED`/hermetisk testet. `VERIFIED` krever en kjøring på NAS med ekte oppsett.
