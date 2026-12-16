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
| `ProcessManager` | `process-manager.ts` | Spawner de ekte inngangene i egen prosessgruppe, readiness med tak, loggtail, `restart()`, dreper hele gruppen |
| `sys-preload.mjs` | `preload/` | `node --import` (kun testmiljø): ruter kjente leverandørverter til FakeWorld, blokkerer og logger alt annet utgående, håndtrykk før oppstart |
| `FakeWorld` | `world/` | `127.0.0.1:0`, én fil per leverandør i `world/vendors/`, forespørselslogg, skriptbar, `unexpectedEgress()` |
| `OwnerDevice` | `owner-device.ts` | Ekte Ed25519-enhetsnøkkel, ekte billett-CLI, `/devices/register`, `/session/authorize`, `/chat` (JSON og SSE) |
| `Rows`, `LogScanner` | `rows.ts`, `log-scanner.ts` | Leser revisjon/kost/meldinger/trace som runtime-rolle under RLS (`isolationReport`); hemmeligheter og `*_failed` i prosesslogger |
| Flytregister | `flows.ts`, `config/system/flows.json` | 76 rader fra flytmatrisen; `defineFlow(id)` knytter en testfil til en rad |

## 3. Profiler og flagg

- Profil = `infra/local/profiles/<navn>.env` med seksjonene `[all]`, `[api]`, `[worker]`, `[migrate]`. `baseline` har alle flagg AV
  (`JARVIS_ENV=dev`). Voice/full-profiler hører til neste pakke.
- Prosess-env bygges KUN av `buildServiceEnv`: nøklene tjenesten får i produksjon (`SERVICE_ENV[tjeneste]` i `infra/local/service-env.mjs`)
  pluss profil og per-kjøring-verdier. Navn utenfor listen, test-only-nøkler og hemmelighetsnavn avvises. Harnessen arver ingenting
  fra testprosessen, og hver spawnet prosess får `NEVER_IN_RUNTIME` assertert tom.
- Et flagg en flyt slår på settes med `system.startApi({ flags: { NAVN: "verdi" } })` og MÅ stå i radens `flagsOn` (vakten sjekker det).
- Hemmeligheter i fixtures komponeres i kjøretid og er aldri leverandørformede; profilene har ingen hemmeligheter.

## 4. FakeWorld

- SYS1a har to leverandører: modell (OpenAI-kompatibel `chat/completions`, med og uten SSE; lokale URL-er peker på `<world>/model/<id>`,
  hostede verter rutes av preloaden) og Telegram Bot API.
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
   Klasse D-flyter MÅ ha negativ test; `tenantProbe: false` krever forklaring i `note`.
2. Lag `modules/system/test/flows/<gruppe>/<id i små bokstaver>.flow.test.ts` (mal: `core/ch-01.flow.test.ts`). Filen starter med
   `const flow = defineFlow("<ID>");` og bruker `flow.step(...)`, `flow.negative(...)`, `flow.tenantProbe(...)` som testnavn.
3. `beforeAll`: `System.create({ label })` og `startApi()` (eventuelt `startWorker()`); `afterAll`: `await system.stop()` og
   `flow.assertObligations()`. Siste steg: `expect(await system.startupFailures()).toEqual([])` og `await system.assertClean()`.
4. Kryss-tenant: `system.db.addTenant("b")` og en egen `OwnerDevice` for B; bevis at A aldri ser B (`Rows.visibleTo`, `isolationReport`).
5. Vakten `flows.guard.test.ts` (standard-suiten) håndhever punktene over statisk, siden flytene selv ikke kjører der. `planned`-tallet
   kan bare gå ned (PINNED i vakten); `skip`/`only`/`todo` er forbudt i flytfiler.
6. Kjør flyten tre ganger på rad; alle tre må være grønne.

## 6. Regler

- **Ingen produksjonsendring** for å få en flyt til å virke. Trenger flyten det: stopp og meld behovet (egen pakke).
- **Ingen omgåelsesvariabler** og ingen flagg tjenesten ikke får i produksjon.
- **Ekte identitet:** ekte Ed25519-enhetsnøkler og ekte signerte godkjenninger; aldri stubbet identitet eller grant.
- **Alle ytre grenser via FakeWorld;** utgående trafikk utenfor blokkeres, logges og feiler flyten.
- **Alle ventinger har tak** (oppstart, readiness, stopp); prosessene dreper hele prosessgruppen og følger testløperen i døden (ingen foreldreløse).
- **Syntetiske data** (repoet er offentlig); ingen personnavn, verter eller hemmeligheter i fixtures.
- Hver flyt har negativ test og kryss-tenant-probe (eller en begrunnet unntaksnote i registeret).

## 7. Grenser: det dette IKKE beviser (`NOT VERIFIED`)

- **NAS og ekte Docker-nett** (compose-nettverk, volumer, `docker.sock`, Home Assistant, ekte vault/Infisical): ikke kjørt her.
- **Ekte leverandører:** ingen ekte modell, Telegram, bank, e-post, kalender eller annen ekstern tjeneste; kun FakeWorld. Ikke dekket i
  modell-fakeen ennå: Anthropic `/v1/messages`, Gemini `:generateContent`, Ollama `/api/chat`; de fleste leverandørvertene har ingen fake
  (tallet står som ratchet i `hosts.guard.test.ts`).
- **Mikrofon, kamera, høyttaler og nettleser:** voice-gateway og browser-gateway startes ikke i SYS1a.
- **Flagg PÅ:** flyter med kapabilitetsflagg (voice, full profil) er `planned`; SYS1a beviser kun baseline (alle flagg AV) pluss modellflagget i CH-02.
- **Tid:** preloaden har en forberedt tidsflytt og registrerer lange intervaller, men full klokkeakselerasjon er ikke tatt i bruk av noen flyt.
- **Egress-sperren er i prosessen, ikke i operativsystemet.** Preloaden patcher Node-nivå (`fetch`, sockets, dns, dgram, prosessstart, workers,
  `process.binding`, `listen`) i api- og worker-prosessen selv. Den sendes som `--import` på kommandolinjen (aldri via `NODE_OPTIONS`). Målt
  etter oppstart i baseline (XX-01, `/proc/*/stat`): hver prosessgruppe har kun node-lederen, ingen barn, og lytter kun på loopback.

### Kjente hull (egress og prosesser)

Ingen av disse er en antakelse; hver er en kjent grense. «Blokkert og logget» gjelder de vektorene matrisevakten viser, ikke alt som er mulig.

- **Ingen sperre på OS-nivå** (nettverks-namespace, `docker --network none`, brannmur): det som går utenom Node sine moduler ses ikke. Et native
  tillegg (`process.dlopen`/`.node`) kan åpne sokler uten å gå via noen patchet funksjon, og `process.binding` blokkeres kun for navnene
  `tcp_wrap`, `udp_wrap`, `cares_wrap`, `pipe_wrap`, `tls_wrap`, `process_wrap` og `spawn_sync`. Anbefalt for SYS1b/PROF1: kjør prosessene i
  `unshare -n` eller `--network none` i tillegg til preloaden (utsatt).
- **Prosessstart er nektet helt** i api og worker (tom tillatelsesliste); en flyt som trenger en binær må få en fake-binær eller en OS-sperre først.
  `spawnAllow` finnes kun for vaktenes egne prober-skript (krever `entryPath`) og kan aldri settes for de ekte inngangene.
- **Barnebarn etter SIGKILL:** vakten mot foreldreløse (`disconnect` gir `exit(143)`) rammer kun lederen. Prosessstart er nektet, så det skal ikke
  finnes barnebarn, men et barnebarn som likevel ble startet ville overleve en SIGKILL av testløperen (utsatt, ingen OS-sperre).
- **Unix-sokler** slippes kun gjennom under harnessens tmp-mappe (rotmappen settes av `ProcessManager` i preload-parametrene, ikke fra miljøet);
  alt annet, `docker.sock` og abstrakte sokler inkludert, er blokkert. En ekte docker-socket-flyt må ha egen sandkasse.
- **To kjente avvik i hva feilen ser ut som:** HTTP/2-økten rapporterer `connect` rett før `error` (Node pakker en håndtak-løs sokkel), og
  `WebSocket` (undici) kaster årsaken. Matrisen holder derfor HTTP/2 i ett sekund før den regner økten som tilkoblet, og WebSocket-raden krever
  kun «ikke tilkoblet» pluss en logget hendelse.
- **Bevis for rene IPv6-former er klassifikasjon, ikke tilkobling:** sandkassen har ikke IPv6-grensesnitt; `::1`, `[::1]` og `::ffff:127.x` er testet
  som navn-/adresseklassifisering, ikke som en faktisk IPv6-forbindelse.
- **Tidshook:** `Date()` uten `new`, `Intl`, `performance.now`, `process.hrtime`, timere og Postgres `now()` følger ikke tidsflyttet. Hooken er
  forberedt og ingen flyt bruker den; **tidssprang-tester (signatur-/billettutløp) må ikke stole på den ennå** (SYS1b).
- **Profiler og fakes:** `profile.ts` kjenner kun tjenestene api, worker og migrate; profilene `voice` og `full` finnes ikke (`profile_missing`).
  Klokkehooken flytter ikke Postgres. SYS1a har kun to fakes (modell, Telegram); resten står som `planned` i registeret.
- Grønn her betyr `CODE_FIXED`/hermetisk testet. `VERIFIED` krever en kjøring på NAS med ekte oppsett.
