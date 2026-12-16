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
- Alt utgående som ikke er loopback blokkeres og logges av preloaden (fetch, sockets, dns, dgram); en forespørsel mot FakeWorld som
  ingen leverandør kjenner teller også. **En flyt feiler hvis `world.unexpectedEgress()` ikke er tom** (`await system.assertClean()`).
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
- **Egress-sperren er i prosessen, ikke i operativsystemet:** preloaden fanger Node-nivå (`fetch`, sockets, dns, dgram) i api- og worker-prosessen
  selv. Den sendes som `--import` på kommandolinjen (aldri via `NODE_OPTIONS`), så barneprosesser og binærer appene selv starter (for eksempel
  docker-CLI) arver den ikke, og et native bibliotek som åpner egne sockets ses ikke; det finnes ingen nettverks-namespace. Målt etter oppstart
  i baseline: hver prosessgruppe har kun node-lederen, ingen barn. En flyt som får appene til å spawne binærer må bruke fake-binærer eller få
  en sperre på OS-nivå (SYS1b).
- Grønn her betyr `CODE_FIXED`/hermetisk testet. `VERIFIED` krever en kjøring på NAS med ekte oppsett.
