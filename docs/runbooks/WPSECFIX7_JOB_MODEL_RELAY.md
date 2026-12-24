# WP-SECFIX7 - modellnøkkelen ut av jobb-containeren (modellrelé): runbook

**Status: `WIRED` i worker, vertsrunner og egress-proxy; reléet er AV som standard (`JARVIS_JOB_MODEL_RELAY` tomt eller `off`). `container`-modus stengt og forsøkstaket gjelder uansett bryter. Alt mot ekte leverandør, ekte Docker, ekte jobbnettverk og NAS er `NOT VERIFIED`.** Kjørt hermetisk: enhetstester, reléet mot embedded Postgres og falsk leverandør, egress-proxyen og vertsrunneren mot falske docker/oppstrøms, og hele flyten med `worker-main.ts` som egen prosess (`apps/api/test/wpsecfix7-flow.test.ts`). I tillegg er Claude Code-CLI kjørt manuelt (ikke i CI) mot en falsk leverandør: 2.1.357 gjennom hele flyten med en verktøyrunde, og 2.1.286 (versjonen i jobb-imaget) fanget lokalt; alle forespørslene passerte reléets kroppskontroll. En annen CLI-versjon kan sende andre felt (kontroller etter oppgradering av jobb-imaget, §6).

**Regelen:** med `enforce` går modellnøkkelen aldri inn i jobb-containeren, modellen nås kun gjennom reléet (samme nødbrems, pause, tilbakekall og kostnadstak som resten av Jarvis), og containeren har ingen direkte tunnel til leverandøren.

## 1. Flyten med `enforce`

1. Worker starter en smal HTTP-lytter (`JARVIS_JOB_MODEL_RELAY_BIND:PORT`); en ugyldig innstilling stopper oppstarten.
2. Per kodejobb, før sandboxen: portene sjekkes (§3) og det utstedes en billett (`jrt_` + 32 tilfeldige byte). Kun SHA-256 av den holdes i minnet; levetid 30 minutter; trekkes tilbake når agenten er ferdig.
3. Vertsrunneren (med `model_relay` i konfig) setter `ANTHROPIC_BASE_URL=http://jarvis-model-relay.internal` i containeren og nekter alt annet enn en billett som `ANTHROPIC_API_KEY` (`model_relay_requires_ticket`). Billetten ligger kun i env på agentens egne kall, aldri i containerens env.
4. Preflight fra sandboxen (`node -e`, gjennom samme proxy som agenten): relé-helse skal svare 204 og `CONNECT api.anthropic.com:443` skal svare 403. Ellers kjøres agenten aldri.
5. Agenten (`claude ... --model <billettens modell>`) -> egress-proxy -> relé -> `ModelGateway` -> leverandøren med vertens nøkkel. Proxyen videresender KUN `POST` til `/v1/messages` (+`?beta=true`) og `/relay/health`, med nytt header-sett; reléet setter nøkkelen selv og ser bort fra alt klienten ellers sender. Av `anthropic-beta` videresendes kun betaene CLI-en faktisk bruker.
6. Hvert kall bokføres i `cost_events` (tenant, jobb, sesjon); revisjonsraden `coding.model_relay` får modell, budsjett, antall kall, kostnad, avslag, avbrudd og antall droppede betaer (kun tellere). Verken kropper, billetter eller nøkler logges.

## 2. Slå på (vertsadmin og eier)

Forutsetning: vertsrunneren og egress-proxyen er installert og virker (`JOB_RUNNER.md` §4; en eldre installasjon må først gjennom §4b der). Alle kommandoer kjøres fra repoets rot på verten. Rekkefølgen er viktig: et halvferdig oppsett feiler LUKKET (ingen kodejobb starter), men gir et vindu uten kodejobber.

1. Hent koden og installer vertstjenestene på nytt. Uten dette kjører runner og proxy gammel kode, som ikke kjenner `model_relay`:
   ```
   git pull
   sudo infra/job-runner/install-host.sh
   sudo systemctl daemon-reload
   ```
2. `.env` på verten: `JARVIS_JOB_MODEL_RELAY=enforce` (krever `JARVIS_JOB_RUNNER=host`). Valgfritt: `_MODEL` (standard `claude-sonnet-5-5`; må ha eksplisitt prisrad, ellers `job_model_relay_model_unpriced`), `_PORT` (standard 8790), `_MAX_CALLS` (1-500, standard 40), `_BIND` (`127.0.0.1`/`0.0.0.0`; override-filen setter `0.0.0.0`).
3. I `/etc/jarvis/job-runner.json` (root-eid, IKKE eksempelfilen): legg til rotseksjonen `"model_relay": { "upstream_port": 8790 }` (lik `_PORT`; valgfritt `max_body_bytes`, standard 8 MiB). `runner.env_allow` må inneholde `ANTHROPIC_API_KEY` (standard).
4. Restart vertstjenestene og kontroller dem:
   ```
   sudo systemctl restart jarvis-egress-proxy jarvis-job-runner
   systemctl is-active jarvis-egress-proxy jarvis-job-runner
   sudo journalctl -u jarvis-egress-proxy -n 20 --no-pager     # forventet: «egress_proxy_started» med model_relay true
   ```
5. Bygg og start worker med alle override-filene du ellers bruker (legg dem til i begge kommandoene), pluss disse to. `--build` er nødvendig: et gammelt image kjenner ikke bryteren og overser den stille:
   ```
   sudo docker compose --env-file .env -f infra/local/docker-compose.yml -f infra/job-runner/docker-compose.job-runner.yml -f infra/job-runner/docker-compose.model-relay.yml up -d --build worker
   sudo docker compose --env-file .env -f infra/local/docker-compose.yml -f infra/job-runner/docker-compose.job-runner.yml -f infra/job-runner/docker-compose.model-relay.yml logs worker | grep job_model_relay_listening
   ```
   `docker-compose.model-relay.yml` publiserer porten KUN på vertens `127.0.0.1` (andre containere i compose-nettet kan nå porten; uten billett får de 401). Uten linjen `job_model_relay_listening` (port og modell) er reléet IKKE på.
6. Kjør én kodejobb og se at den fullføres, at `coding.model_relay` står i revisjonsloggen og at `cost_events` har rader med jobb-id-en.

**Senere oppdateringer:** bruk alle override-filene du ellers bruker, pluss disse to (`docker-compose.job-runner.yml` og `docker-compose.model-relay.yml`), i hver `up`-kommando, også i oppdateringsprosedyrene for NAS-en (f.eks. `NAS_UPDATE_HF1_HF2.md`, som ikke har dem i `up`-kommandoene). Ellers faller porten eller runner-koblingen bort og kodejobber feiler lukket. Endrer en `git pull` `ops/job-runner/` eller `infra/job-runner/`, gjentas steg 1 og 4.

**Halvveis-tilstander:**

| Tilstand | Det som skjer |
|---|---|
| Verten har `model_relay`, worker er `off` (eller worker-imaget er gammelt) | hver kodejobb feiler `model_relay_requires_ticket` |
| Worker er `enforce`, verten mangler seksjonen | `job_model_relay_unavailable health=405` |
| Seksjonen er lagt inn, men koden på verten er gammel (steg 1 hoppet over) | runner og proxy starter ikke (`config_unknown_key`): ingen kodejobb kan kjøre (`host_job_runner_error:unreachable`) |
| Override-filen for reléet mangler | `job_model_relay_unavailable health=403` (proxyen får ikke kontakt) |
| Worker-imaget er gammelt og verten mangler seksjonen | bryteren overses STILLE: nøkkelen går i sandbox-env som før. Derfor loggkontrollen i steg 5 |

**Slå av:** sett `JARVIS_JOB_MODEL_RELAY=off` (eller tom), fjern `model_relay`-seksjonen, `sudo systemctl restart jarvis-egress-proxy jarvis-job-runner`, og kjør `up -d worker` uten override-filen for reléet. Da er oppførselen som før pakken (nøkkelen går inn i sandbox-env; se `JOB_RUNNER.md` om restrisikoen).

**Tilbakerulling av koden:** fjern `model_relay` fra `job-runner.json` FØR koden rulles tilbake (eldre kode avviser nøkkelen som ukjent og starter ikke). Deretter `git checkout <forrige commit>`, `sudo infra/job-runner/install-host.sh`, `sudo systemctl daemon-reload`, restart av begge tjenestene, og `up -d --build worker` uten override-filen for reléet.

**Egress-enheten:** `jarvis-egress-proxy.service` har `IPAddressDeny` kommentert ut. Slår du den på med `127.0.0.0/8`, når proxyen ikke reléet på loopback (`relay_unavailable`): legg da `127.0.0.1` i `IPAddressAllow`.

## 3. Hva som stopper -> hva som ikke stopper (med `enforce`)

| Kontroll | Virkning | Ikke dekket |
|---|---|---|
| Kill switch | ingen ny billett (`kill_switch_active`); hvert kall nektes; en pågående strøm brytes (sjekkes ca. hvert 2. sekund). En bremsestatus som ikke lar seg lese nekter også | en allerede sendt forespørsel kan være behandlet hos leverandøren (kostnaden bokføres) |
| Pause `model:anthropic`, frys eller tilbakekall av `ANTHROPIC_API_KEY` | samme (`provider_paused`), i tillegg SECFIX3-sjekken før sandboxen | stemmegatewayen (SECFIX3b) |
| Jobbens kostnadstak `model_budget_ore` | `min(tallet, 20 000)` øre; 0 -> `coding_job_model_budget_zero`; før hvert kall reserveres input (fra størrelsen på forespørselen) pluss output, `max_tokens` kuttes til det jobben har råd til (minst 2 048 tokens, ellers `job_budget_exhausted`) | små budsjett gir få kall: ca. 80 øre for ett kall med 30 000 tokens input (eksempelpris i repoet); anslaget er konservativt, ikke eksakt (§6) |
| Dagstak (`JARVIS_TOOL_TURN_DAILY_CAP_ORE`, standard 3 000 øre; 0 = av) | alt forbruk for tenanten i dag, delt med verktøyturene: `daily_cap_reached` | reparasjonsjobbenes budsjett (20 000) er større enn standard dagstak: dagstaket binder |
| Maks kall per jobb (standard 40) og maks 4 samtidige | `job_call_limit`, `too_many_in_flight` | |
| Månedsnivå, Claude-kreditten (`JARVIS_CLAUDE_BUDGET_USD`), ratebegrensning 60/min (DELT med resten av gatewayen; kun kall som sendes videre teller) | `budget_hard_blocked`, `budget_needs_approval`, `claude_budget_closed`, `rate_limited` | |
| Stopp av worker (`docker stop`, ny utrulling) | pågående kall avbrytes og bokføres med reservasjonen, revisjonsraden skrives, ingen nye jobber claimes, og prosessen er ute innen dockers frist. Kodejobben som ble avbrutt ender som feilet (kodejobber gjenopptas ikke) | hardt drap (SIGKILL, strømbrudd): pågående kall blir ikke bokført |
| Jobbens kropp | kun felt fra en tillatelsesliste; serververktøy (web_search m.fl.), fjernkilder (URL-bilder/-dokumenter), `count_tokens` og andre stier nektes; base64-dokumenter (PDF) byttes med en kort tekst og sendes ikke (§6); bilder kun som jpeg, png, gif eller webp (et bilde hvis innhold ikke starter slik formatet gjør, byttes med en kort tekst og sendes ikke); tekstdokumenter kun som `text/plain`; maks 8 MiB | det agenten sender som TEKST til modellen (repo-innhold) går til leverandøren: det er selve jobben |

## 4. Feilkoder

- **Jobbfeil:** `coding_job_model_budget_zero`; `job_model_relay_refused:<årsak>` (bl.a. `shutting_down` under nedstenging); `job_model_relay_unavailable[ health=<kode>| vendor_connect=<kode>]`; `claude_code_cli_failed: ... jarvis_relay:<årsak>` (CLI-en fikk et avslag fra reléet midt i jobben); `model_relay_requires_ticket`; `coding_job_attempts_exhausted`.
- **Worker-oppstart:** `job_model_relay_mode_invalid`, `job_model_relay_model_unpriced`, `job_model_relay_bind_invalid`, `job_model_relay_port_invalid`, `job_model_relay_max_calls_invalid`, `job_model_relay_listen_failed:<kode>`.
- **Logger:** worker `job_model_relay_listening` ved oppstart og `{"msg":"job_model_relay","event":"refused","reason":...,"task_id":...}`; `job_model_relay_booking_failed` (bokføringen til `cost_events` feilet: beløp, modell og tokentall står i linjen, så den kan føres etterpå); proxyen `relay_forwarded`, `relay_denied`, `relay_failed`, `connect_denied` (`model_vendor_direct_refused`).

## 5. Gjelder uansett bryter

- **Daglig brief** viser bare jobbene til den som spør (også eieren ser bare egne), og linjen om Claude-kreditten vises bare til eieren.
- **`JARVIS_JOB_RUNNER=container` er stengt** og feiler lukket (`job_container_runner_not_configured:container_mode_disabled_model_key_exposure:use_JARVIS_JOB_RUNNER=host`): den la nøkkelen rett i containeren. Bruk `host` (`JOB_RUNNER.md` §13).
- **Forsøkstak:** en kodejobb som allerede har brukt `max_attempts` (krasj og ny plukking) kjører ikke agenten igjen (`coding_job_attempts_exhausted`). Det ubrukte `modified`-sjekkpunktet er fjernet.

## 6. Grenser og ikke-verifisert

- **Selvmodifiseringens kodejobber** (`self_modification.propose_code_change`) har i dag `model_budget_ore: 0` og feiler derfor `coding_job_model_budget_zero` så lenge `enforce` er på. Selvendring er frosset i dag (D-397), så det stopper ingenting som kjører; jobbene må få et budsjett i kode før frysen oppheves sammen med reléet (beslutning, ikke gjort i denne pakken). Reparasjonsjobber har budsjett (standard 20 000); delegerte chat-jobber er ikke kodejobber.
- **Reservasjonene ligger i worker-prosessen** og takene forutsetter ÉN worker: en andre worker-instans ville hatt egne reservasjoner (bokført forbruk deles via `cost_events`), og en omstart midt i et kall uten ryddig nedstenging mister reservasjonen.
- **PDF i kodejobber er slått av (`PARTIAL`):** leverandøren tar betalt per side, og sidetallet kan ikke utledes av filstørrelsen, så en liten fil kunne kostet mange ganger reservasjonen. Reléet sender derfor ikke base64-dokumenter: blokken (også inne i et verktøyresultat) byttes med teksten «[PDF utelatt: PDF-innhold sendes ikke gjennom modellreléet.]», og agenten får ikke innholdet. Tekst- og innholdsdokumenter og bilder går som før. Slås på igjen først når reservasjonen regner per side. Gjelder kun med `enforce`.
- **Kostnadsanslaget før sending** er konservativt, ikke eksakt: tekst regnes som UTF-8-byte/3 og hvert bilde som 4 800 tokens. Svært tett tekst (lange hex- eller base64-strenger som tekst) kan bli underestimert; det bokførte tallet kommer uansett fra leverandørens tokenregnskap.
- **Bokføring ved brudd:** kun feil som beviselig kom før noe ble sendt (navneoppslag, tilkobling, TLS-håndtrykk) gir 0 øre; brudd, frist eller ugyldig svar etter det bokfører reservasjonen (aldri for lite). Går jobben før videresending, sendes og bokføres ingenting; etter komplett svar bokføres det faktiske forbruket.
- **`anthropic-beta`:** kun betaene den pinnede CLI-en sender videresendes (`RELAY_BETA_ALLOWLIST` i `packages/provider-adapters/src/anthropic.ts`); ukjente droppes stille og telles i revisjonen (`betas_dropped`). Noen betaer endrer pris, så listen utvides kun etter vurdering.
- `NOT VERIFIED`: ekte leverandør (også prisradene), ekte Docker, brannmur og systemd på NAS, override-filens portpublisering, om en ny Claude Code-versjon holder seg innenfor tillatelseslistene. Etter en oppgradering av jobb-imaget: kjør én jobb; `body_*`-avslag i worker-loggen betyr at et nytt felt må vurderes (`packages/provider-adapters/src/anthropic-relay.ts`), og `betas_dropped` over 0 i revisjonen at CLI-en sender en ny beta.
- Egress-proxyen bufrer hele forespørselen (maks 8 MiB x 16 tilkoblinger per jobb-IP); enheten har ikke `MemoryMax`.
- Domain fronting gjennom andre allowlistede verter (`JOB_RUNNER.md` §10) er uendret; med `enforce` har leverandørdomenet ingen tunnel.
- Lytteren er uten TLS på loopback/compose-nettet; billetten er kortlevd og jobbbundet, og gir kun `POST /v1/messages` innenfor jobbens tak.
