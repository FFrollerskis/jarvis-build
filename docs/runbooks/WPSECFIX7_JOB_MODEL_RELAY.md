# WP-SECFIX7 - modellnøkkelen ut av jobb-containeren (modellrelé): runbook

**Status: `WIRED` i worker, vertsrunner og egress-proxy; reléet er AV som standard (`JARVIS_JOB_MODEL_RELAY` tomt eller `off`). `container`-modus stengt og forsøkstaket gjelder uansett bryter. Alt mot ekte leverandør, ekte Docker, ekte jobbnettverk og NAS er `NOT VERIFIED`.** Kjørt hermetisk: enhetstester, reléet mot embedded Postgres og falsk leverandør, egress-proxyen og vertsrunneren mot falske docker/oppstrøms, og hele flyten med `worker-main.ts` som egen prosess (`apps/api/test/wpsecfix7-flow.test.ts`). I tillegg er Claude Code-CLI 2.1.357 kjørt ÉN gang lokalt (manuelt, ikke i CI) gjennom hele flyten mot en falsk leverandør, inkludert en verktøyrunde: forespørslene passerte reléets kroppskontroll. En annen CLI-versjon kan sende andre felt (kontroller etter oppgradering av jobb-imaget, §6).

**Regelen:** med `enforce` går modellnøkkelen aldri inn i jobb-containeren, modellen nås kun gjennom reléet (samme nødbrems, pause, tilbakekall og kostnadstak som resten av Jarvis), og containeren har ingen direkte tunnel til leverandøren.

## 1. Flyten med `enforce`

1. Worker starter en smal HTTP-lytter (`JARVIS_JOB_MODEL_RELAY_BIND:PORT`); en ugyldig innstilling stopper oppstarten.
2. Per kodejobb, før sandboxen: portene sjekkes (§3) og det utstedes en billett (`jrt_` + 32 tilfeldige byte). Kun SHA-256 av den holdes i minnet; levetid 30 minutter; trekkes tilbake når agenten er ferdig.
3. Vertsrunneren (med `model_relay` i konfig) setter `ANTHROPIC_BASE_URL=http://jarvis-model-relay.internal` i containeren og nekter alt annet enn en billett som `ANTHROPIC_API_KEY` (`model_relay_requires_ticket`). Billetten ligger kun i env på agentens egne kall, aldri i containerens env.
4. Preflight fra sandboxen (`node -e`, gjennom samme proxy som agenten): relé-helse skal svare 204 og `CONNECT api.anthropic.com:443` skal svare 403. Ellers kjøres agenten aldri.
5. Agenten (`claude ... --model <billettens modell>`) -> egress-proxy -> relé -> `ModelGateway` -> leverandøren med vertens nøkkel. Proxyen videresender KUN `POST` til `/v1/messages` (+`?beta=true`) og `/relay/health`, med nytt header-sett; reléet setter nøkkelen selv og ser bort fra alt klienten ellers sender.
6. Hvert kall bokføres i `cost_events` (tenant, jobb, sesjon); revisjonsraden `coding.model_relay` får modell, budsjett, antall kall, kostnad og avslag (kun tellere). Verken kropper, billetter eller nøkler logges.

## 2. Slå på (vertsadmin og eier)

Rekkefølgen er viktig: et halvferdig oppsett feiler LUKKET (ingen kodejobb starter), men gir et vindu uten kodejobber.

1. `.env` på verten: `JARVIS_JOB_MODEL_RELAY=enforce` (krever `JARVIS_JOB_RUNNER=host`). Valgfritt: `_MODEL` (standard `claude-sonnet-5-5`; må ha eksplisitt prisrad, ellers `job_model_relay_model_unpriced`), `_PORT` (standard 8790), `_MAX_CALLS` (1-500, standard 40), `_BIND` (`127.0.0.1`/`0.0.0.0`; override-filen setter `0.0.0.0`).
2. Start worker med begge override-filene:
   `docker compose --env-file .env -f infra/local/docker-compose.yml -f infra/job-runner/docker-compose.job-runner.yml -f infra/job-runner/docker-compose.model-relay.yml up -d worker`
   Den siste publiserer porten KUN på vertens `127.0.0.1` (andre containere i compose-nettet kan nå porten; uten billett får de 401).
3. I `/etc/jarvis/job-runner.json` (root-eid, IKKE eksempelfilen): legg til rotseksjonen `"model_relay": { "upstream_port": 8790 }` (lik `_PORT`; valgfritt `max_body_bytes`, standard 8 MiB). `runner.env_allow` må inneholde `ANTHROPIC_API_KEY` (standard). `sudo systemctl restart jarvis-job-runner jarvis-egress-proxy`.
4. Kjør én kodejobb og se at den fullføres, at `coding.model_relay` står i revisjonsloggen og at `cost_events` har rader med jobb-id-en.

**Halvveis-tilstander:** verten har `model_relay` men worker er `off` -> hver kodejobb feiler `model_relay_requires_ticket`. Worker er `enforce` men verten mangler seksjonen (eller proxyen er gammel) -> `job_model_relay_unavailable health=405`. Override-filen mangler -> `job_model_relay_unavailable health=403` (proxyen får ikke kontakt).

**Slå av:** `JARVIS_JOB_MODEL_RELAY=off` (eller tom), fjern `model_relay`-seksjonen, start de tre tjenestene på nytt. Da er oppførselen som før pakken (nøkkelen går inn i sandbox-env; se `JOB_RUNNER.md` om restrisikoen).

**Egress-enheten:** `jarvis-egress-proxy.service` har `IPAddressDeny` kommentert ut. Slår du den på med `127.0.0.0/8`, når proxyen ikke reléet på loopback (`relay_unavailable`): legg da `127.0.0.1` i `IPAddressAllow`.

## 3. Hva som stopper -> hva som ikke stopper (med `enforce`)

| Kontroll | Virkning | Ikke dekket |
|---|---|---|
| Kill switch | ingen ny billett (`kill_switch_active`); hvert kall nektes; en pågående strøm brytes (sjekkes ca. hvert 2. sekund). En bremsestatus som ikke lar seg lese nekter også | en allerede sendt forespørsel kan være behandlet hos leverandøren (kostnaden bokføres) |
| Pause `model:anthropic`, frys eller tilbakekall av `ANTHROPIC_API_KEY` | samme (`provider_paused`), i tillegg SECFIX3-sjekken før sandboxen | stemmegatewayen (SECFIX3b) |
| Jobbens kostnadstak `model_budget_ore` | `min(tallet, 20 000)` øre; 0 -> `coding_job_model_budget_zero`; før hvert kall reserveres input (fra størrelsen på forespørselen) pluss output, `max_tokens` kuttes til det jobben har råd til (minst 2 048 tokens, ellers `job_budget_exhausted`) | små budsjett gir få kall: ca. 80 øre for ett kall med 30 000 tokens input (eksempelpris i repoet) |
| Dagstak (`JARVIS_TOOL_TURN_DAILY_CAP_ORE`, standard 3 000 øre; 0 = av) | alt forbruk for tenanten i dag, delt med verktøyturene: `daily_cap_reached` | reparasjonsjobbenes budsjett (20 000) er større enn standard dagstak: dagstaket binder |
| Maks kall per jobb (standard 40) og maks 4 samtidige | `job_call_limit`, `too_many_in_flight` | |
| Månedsnivå, Claude-kreditten (`JARVIS_CLAUDE_BUDGET_USD`), ratebegrensning 60/min (DELT med resten av gatewayen) | `budget_hard_blocked`, `budget_needs_approval`, `claude_budget_closed`, `rate_limited` | |
| Jobbens kropp | kun felt fra en tillatelsesliste; serververktøy (web_search m.fl.), fjernkilder (URL-bilder/-dokumenter), `count_tokens` og andre stier nektes; maks 8 MiB | det agenten sender som TEKST til modellen (repo-innhold) går til leverandøren: det er selve jobben |

## 4. Feilkoder

- **Jobbfeil:** `coding_job_model_budget_zero`; `job_model_relay_refused:<årsak>`; `job_model_relay_unavailable[ health=<kode>| vendor_connect=<kode>]`; `claude_code_cli_failed: ... jarvis_relay:<årsak>` (CLI-en fikk et avslag fra reléet midt i jobben); `model_relay_requires_ticket`; `coding_job_attempts_exhausted`.
- **Worker-oppstart:** `job_model_relay_mode_invalid`, `job_model_relay_model_unpriced`, `job_model_relay_bind_invalid`, `job_model_relay_port_invalid`, `job_model_relay_max_calls_invalid`, `job_model_relay_listen_failed:<kode>`.
- **Logger:** worker `{"msg":"job_model_relay","event":"refused","reason":...,"task_id":...}`; proxyen `relay_forwarded`, `relay_denied`, `relay_failed`, `connect_denied` (`model_vendor_direct_refused`).

## 5. Gjelder uansett bryter

- **`JARVIS_JOB_RUNNER=container` er stengt** og feiler lukket (`job_container_runner_not_configured:container_mode_disabled_model_key_exposure:use_JARVIS_JOB_RUNNER=host`): den la nøkkelen rett i containeren. Bruk `host` (`JOB_RUNNER.md` §13).
- **Forsøkstak:** en kodejobb som allerede har brukt `max_attempts` (krasj og ny plukking) kjører ikke agenten igjen (`coding_job_attempts_exhausted`). Det ubrukte `modified`-sjekkpunktet er fjernet.

## 6. Grenser og ikke-verifisert

- **Selvmodifiseringens kodejobber** (`self_modification.propose_code_change`) har i dag `model_budget_ore: 0` og feiler derfor `coding_job_model_budget_zero` så lenge `enforce` er på. Gi dem et budsjett i kode før du er avhengig av dem sammen med reléet (beslutning, ikke gjort i denne pakken). Reparasjonsjobber har budsjett (standard 20 000); delegerte chat-jobber er ikke kodejobber.
- `NOT VERIFIED`: ekte leverandør (også prisradene), ekte Docker, brannmur og systemd på NAS, override-filens portpublisering, om en ny Claude Code-versjon holder seg innenfor tillatelseslisten. Etter en oppgradering av jobb-imaget: kjør én jobb; `body_*`-avslag i worker-loggen betyr at et nytt felt må vurderes (`packages/provider-adapters/src/anthropic-relay.ts`).
- Egress-proxyen bufrer hele forespørselen (maks 8 MiB x 16 tilkoblinger per jobb-IP); enheten har ikke `MemoryMax`.
- Brutt tilkobling før leverandøren har svart bokfører reservasjonen (aldri for lite); etter komplett svar bokføres det faktiske forbruket.
- Domain fronting gjennom andre allowlistede verter (`JOB_RUNNER.md` §10) er uendret; med `enforce` har leverandørdomenet ingen tunnel.
- Lytteren er uten TLS på loopback/compose-nettet; billetten er kortlevd og jobbbundet, og gir kun `POST /v1/messages` innenfor jobbens tak.
