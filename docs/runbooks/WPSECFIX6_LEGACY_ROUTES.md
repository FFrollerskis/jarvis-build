# WP-SECFIX6 - eldre grant-ruter på nivå med søsterrutene

**Status: BYGGET OG KOBLET (`WIRED`) i api-prosessen og modulene, IKKE VERIFISERT (`NOT VERIFIED`) på eierens NAS/host.** Alt under er testet mot embedded Postgres, kildevakter og den ekte `ToolGateway`; ingen produksjonskjøring, ingen ekte leverandørkall,
ingen ekte enhet. Ingen nye flagg, ingen migrasjon, ingen ny avhengighet. Hva som IKKE er dekket står i §6 (`DEFERRED`/`PARTIAL`). Leverandørdokumentasjon er ubetrodd data og er ikke lagt til grunn for noe som står som `NOT VERIFIED`.

## 1. Hva er strammet inn

Eldre grant-ruter og verktøy hadde svakere porter enn søsterrutene som kom senere (eier, step-up, avgrensning til kallerens egne data). Hvert punkt under har en test som feiler mot den gamle koden og består mot den nye; rød-først-bevis og mutanter står i leveranserapporten.

| Punkt | Endring | Status | Test |
|---|---|---|---|
| R1 | `owner_controls.get_control_state` og eier-lesingene i `executive` (`EXECUTIVE_OWNER_ONLY_READS`: kontrollflate, delegasjonstavle, connector-status, kapabilitetsstatus, selvdiagnose, SLO, evolusjon, AI-mesh) er `owner_only`: gatewayen nekter alle andre enn den autentiserte eieren, også via `/executive/query`, chat og jobber. Chat gir én fast, ærlig avvisning (`explainToolFailure("owner_only")`). Kallerens egen attention-kø (`situations`-lesingene) er uendret | WIRED | `secfix6-owner-reads`, `secfix6-registry-guard` |
| R2 | seks docker/gce-mutasjoner (docker redeploy/stop/start, gce start/stop/reset) har `step_up_required: true` i definisjonen, slik at kjeden også er lukket når en rute ikke selv krever det (`/infra/execution/mutate`, `/infra/recovery/attempt`) | WIRED | `secfix6-registry-guard`, `secfix6-route-gates` |
| R3 | `/infra/resume` krever step-up (å oppheve en pause åpner for ekstern effekt); `pause` og `degrade` reduserer risiko og er uten krav | WIRED | `secfix6-route-gates` |
| R4 | `/tasks/submit` krever eier, og step-up for kontrakter med ekstern effekt (kodejobb, verktøyjobb med skrivende verktøy eller verktøy som ikke lar seg bevise som lesing); `model_budget_ore` har tak i skjemaet | WIRED (tak i skjema); **DEFERRED** (håndhevelse av budsjettet under kjøring) | `secfix6-route-gates`, `secfix6-task-service` |
| R5 | `/incidents/evidence/add`, `/incidents/transition` og `/incidents/diagnosis/create` krever eier; `asserted_by` avledes fra identiteten, aldri fra kroppen | WIRED | `secfix6-route-gates` |
| R6 | de fire finans-webhookene (stripe, vipps, neonomics, wallester) ligger i de strenge `AUTH_ROUTES` (per-IP-grense før noe leses) og bruker `readRawBodyGuarded`; utad ett enhetlig avslag (samme status og tekst uansett grunn); intern årsakskode i loggen. Leverandørenes gjentakssemantikk er `NOT VERIFIED` og antas ikke | WIRED | `secfix6-finance-webhooks` |
| R7 | tilbakekall av en IdP-kobling (`revoke`) krever samme step-up som `link` | WIRED | `secfix6-route-gates`, `wpmc1a-oidc-routes` |
| R8 | register og vakter: (a) hver klasse D-verktøydefinisjon har `step_up_required` eller en navngitt, begrunnet unntaksoppføring; (b) hver skrive-rute har én auth-klasse (`eier+step-up`, `eier`, `grant`, `anonym`) i `route_auth`, og klassen sammenlignes med koden | WIRED (CI-port) | `secfix6-registry-guard`, `secfix6-route-auth-register` |
| R9 | `TaskService.submit`/`create` avviser en delegert identitet (`delegation_id`) | WIRED | `secfix6-task-service` |
| R10 | `max_attempts` har tak 3 i kontrakten; `TaskService.get` er avgrenset til kallerens egne oppgaver (eieren leser alle) | WIRED | `secfix6-task-service`, `secfix6-task-scope-db`, `contracts` |
| R11 | `/recovery/request` med et autentisert grant krever step-up (en start nedgraderer alle enheter til personen) | WIRED | `wpmc4b-recovery-routes`, `wpmc4b-recovery` |
| R12 | uautentiserte avslag i gjenopprettingen teller per kilde | WIRED (hybrid: se §6) | `secfix6-recovery-rate` |
| R13 | eier-portene i familieflaten krever en ikke-delegert identitet (`delegation_id === undefined`, som `ownerPredicate`); aktøren bærer `delegation_id`; tjenesten avviser en delegert identitet før databasen røres; statisk vakt mot eier-sammenligninger uten `delegation_id` | WIRED; øvrige eier-sammenligninger på `person_id` alene står på en navngitt liste (**DEFERRED**, §6) | `secfix6-family-owner`, `secfix6-family-circle` |
| R14 | «dedikert sirkel» håndheves løpende for ikke-eier-medlemmer: har sirkel-tenanten andre rom enn `shared`, avvises medlemmenes handlinger med `circle_not_dedicated` (utmelding virker alltid; eieren er unntatt) | **PARTIAL**: kun familietjenesten, ingen migrasjon (§6) | `secfix6-family-circle` |
| R15 | alle klasse A/B-verktøy og ruter en ikke-eier med gyldig økt når er klassifisert (§5); eierens opplysninger er `owner_only` | WIRED | `secfix6-registry-guard`, `secfix6-route-auth-register` |

## 2. Hva eieren merker

- **Flere step-up-spørsmål (enhetssignert økt fra en eier-kanal):** oppheving av pause (`/infra/resume`), innsending av en oppgave med ekstern virkning (`/tasks/submit`), tilbakekall av en IdP-kobling, docker- og gce-mutasjoner (også når de kommer fra chat eller en agent), og start av kontogjenoppretting mens eieren er innlogget.
- **Eieren selv er uendret** for alt som allerede gikk: ingen kunstig godkjenningssperre for eieren (sovereign owner-modus er uendret). Det som er nytt er at porten finnes, ikke at eieren får mindre.
- **Andre samtaleparter** (et medlem i en annen tenant, en delegert identitet, en gjest) får en fast, kort avvisning for eierens opplysninger i chat, og `403 tool_denied` med årsaken `owner_only` fra `/executive/query`. De ser fortsatt sin egen attention-kø og sine egne data.
- **Oppgaver:** `max_attempts` over 3 og `model_budget_ore` over 20 000 avvises av kontrakten. Eksisterende rader med høyere verdier vil feile kontraktparsingen hos workeren: sjekk køen før utrulling.
- **Webhooks:** leverandørene får ett enhetlig avslag uansett årsak. Et ikke-konfigurert webhook-endepunkt svarer 4xx (ikke 503).

## 3. Kartlagte kallere

**R2 (docker/gce-mutasjoner).** Produksjonskallere av de seks definisjonene: `/infra/execution/mutate` (docker, via `modules/incidents/src/infra-execution.ts`), `/infra/recovery/attempt` (docker, via gjenopprettingsregisteret i `modules/incidents/src/recovery.ts`; ruten krever step-up når definisjonen har `step_up_required`, og de tre docker-definisjonene har det nå), og verktøyflatene for chat og agenter (klasse D: godkjenning og nå step-up). gce-mutasjonene har ingen HTTP-rute; de nås kun via verktøyflatene. Alle rutene krevde allerede eier og step-up; endringen gjør kjeden lukket også for et kall som ikke går via ruten.

**R4 (`/tasks/submit`).** Ingen kode i repoet kaller ruten over HTTP (dashbordet bruker den ikke). Jobber fra chat-delegering, selvmodifikasjon og hendelsesreparasjon opprettes i prosess via `TaskService` og påvirkes ikke av rutens nye porter; de påvirkes av R9/R10 (ingen delegert identitet, tak på forsøk og budsjett). Eksterne API-klienter som sender kodejobber eller verktøyjobber må nå være eier med signert økt.

## 4. Register og vakter (R8)

- **R8a** `apps/api/test/secfix6-registry-guard.test.ts`: leser de ekte produksjonsdefinisjonene (`apps/api/test/support/production-registry.ts`). Hver klasse D-definisjon har `step_up_required: true` eller står i `STEP_UP_EXEMPT_CLASS_D` med en begrunnelse (nødbremser som skal virke uten signert enhet; eksterne effekter der porten er klasse D-kjeden og som står utenfor dette arbeidet; legacy HA; kommunikasjon som er `owner_only`). Et nytt klasse D-verktøy uten begge feller testen.
- **R8b** `config/security/kill-switch-routes.json` har to nye nøkler: `route_auth` (rute til `eier+step-up` | `eier` | `grant` | `anonym`, nøyaktig de samme nøklene som `routes`) og `route_auth_by` (hvor kravet håndheves når det ikke er et kall i selve rutens blokk; påkrevd for `anonym`). Vakten `apps/api/test/secfix6-route-auth-register.test.ts` leser rute-blokkene med TypeScript-parseren og tabellene for visjon, situasjonssignaler, familie og DAV, og feller når koden er svakere enn registeret.
- **Ny rute:** legg den i `routes` (SECFIX4-vakten feller ellers) og i `route_auth`; velg klassen etter den sterkeste handlingen ruten kan utføre, og forklar i `route_auth_by` når kravet håndheves i gateway, policy eller tjeneste.
- **Kjent grense:** analysen ser kall i blokken, ikke hva de kalte funksjonene gjør. Der kravet ligger nedstrøms (`/executive/mutate`, `/owner-controls/connector-credentials`, eksterne leverandørkall) står `route_auth_by` som eneste dekning, og gatewayens egne tester (`owner_only`, `credential_not_bound_to_identity`, `step_up_required`) bærer håndhevelsen.

## 5. R15: hva en ikke-eier med gyldig økt når

Tag (i) = kallerens egne data (avgrenset til identitetens tenant og rom, eller personen); (ii) = eierens opplysninger eller en eier-handling (nå `owner_only` eller `parameterAuthorizer`); (iii) = bevisst delt innen tenanten (tenanten er tillitsgrensen).

- **(ii), nå `owner_only`:** `executive` {`get_control_surface_status`, `get_delegation_board`, `get_connector_status`, `get_capability_status`, `get_self_diagnosis`, `get_slo_report`, `get_evolution_report`, `get_ai_mesh_status`, `get_value_report`}, `owner_controls.get_control_state`, `owner_controls.test_connector`, `run_rate.record_connector_maintenance`. Verdirapporten (`get_value_report`, ruten `/value/query` og hurtigbanen i chat) står her fordi den bærer byggerløkke-status og, med forslagsflagget på, utledede driftsforslag med begrunnelse: den er ikke avgrenset til kallerens identitet. Eieren mister ingenting; andre medlemmer av tenanten får `owner_only`, og hurtigbanen svarer ærlig at den ikke kan lese.
- **(ii), `parameterAuthorizer` (eier og signert økt):** de ni kontrollsenterlesingene, `get_infra_status`, `cancel_task`, `run_golden_suite`.
- **(i):** `consent`, `conversation_graph`, `knowledge`, `memory`, `situations`, `tasks`, og i `executive`: `get_attention_queue`, `get_attention_item`, `get_pause_state`, `get_finance_kill_switch`, `resolve_situation`.
- **(iii):** `business`, `contract`, `finance` (+ `neonomics`, `spend`, `stripe`, `vipps`, `wallester`), `governance`, `growth`, `operations`, `product`, `run_rate` (lesing), `support`.
- Antall nåbare handlinger per familie er festet i vakten; en ny handling i en eksisterende familie må vurderes. At avgrensningen til tenant og rom faktisk holdes i hver transport er ikke kodeverifisert enkeltvis her; tenant-RLS og gatewayens identitetsbinding er det som bærer den.
- **Ruter:** `/infra/status` er bevisst delt (driftsmodus), men listen over frosne connectorer leses kun for eieren. `/chat/jobs` er avgrenset til personens egne jobber. Øvrige grant-ruter er tenant-avgrenset (se `route_auth` og `route_auth_by`).

## 6. Gjenstående og avgrensninger

- **DEFERRED, håndhevelse av `model_budget_ore`:** taket gjelder skjemaet. Håndhevelse under kjøring krever en øre-til-dollar-konfigurasjon, et verifisert budsjettflagg i CLI-en, kostnad fra CLI-ens JSON og feiling av jobben ved overskridelse. Ingen av delene er bygget.
- **Ikke endret:** `TaskService.cancel` er uavgrenset (kun eier når ruten når den i dag).
- **R12 er en hybrid:** avslag teller per kilde, men tenant-taket kan fortsatt fylles av mange kilder (to medlemmer x (3+2) per kilde per time fra 12 kilder). Telling av distinkte kilder er **DEFERRED**.
- **R13:** andre eier-sammenligninger på `person_id` alene (selvmodifikasjon, situasjoner, abonnementer, tuning, planleggerkilde, oppgavetjenesten) står på `ACCEPTED`-listen i `secfix6-family-owner.test.ts` med begrunnelse: ingen produksjonsvei setter `delegation_id` på en grant-identitet i dag. **DEFERRED** til en delegert grant-vei innføres.
- **R14 er PARTIAL:** et medlems generiske økt for et rom som er lagt til etter at medlemmet kom inn kan fortsatt oppløses på plattformnivå. Sjekken i identitetslaget (`checkAuthorizationOn`) er ikke bygget fordi de gylne SQL-pinnene (`wpmc4a-golden-sql`, `wpmc4a-off-differential`, `wpmc2-identity-v2`) låser setningsrekkefølgen og pakken ikke har migrasjon. Oppfølging: en databasebegrensning som nekter rom i en krets-tenant med aktive ikke-eier-medlemmer (krever migrasjonsnummer).
- **Eksterne effekter uten `step_up_required` (8 klasse D-definisjoner):** `email.send`, `microsoft_outlook.send_mail`, `drive` (`delete_permanent`, `create_permission`, `update_permission`, `delete_permission`), `github.merge_pr`, `mcp_zapier.call_tool`. De står på unntakslisten i R8a, og avgjørelsen om å kreve step-up også der er ikke tatt. `github.delete_branch` har step-up siden fiksrunde 1 (definisjonen bærer `step_up_required`, også for `/infra/recovery/attempt`); unntakslisten er festet til 23 oppføringer (8 sikkerhetsbrytere, 8 eksterne effekter, 2 gamle hjem-definisjoner, 5 kommunikasjon).
- **Ikke gate på ruten:** `/executive/mutate` og `/owner-controls/connector-credentials` har step-up i ruten, men eier-kravet håndheves i ToolGateway og policy (se `route_auth_by`).
- **Systemflytene (ekte api- og worker-prosesser mot embedded Postgres, FakeWorld for ytre grenser) er kjørt hermetisk:** CH-01, CH-02, SYS-selfcheck og XX-01 er grønne (`pnpm test:system`, se `docs/runbooks/SYSTEM_FLOWS.md`). XX-01 sonderer alle ruter uten identitet og logger nå de fire finans-webhook-avslagene (fast årsakskode, aldri kropp eller hemmelighet); flyten tillater akkurat den meldingen med en begrunnelse, etter å ha vist at linjene ble sett. Dette er ikke verifisert på eierens NAS (`NOT VERIFIED`).

## 7. Kjøring

`pnpm exec vitest run apps/api/test/secfix6-*.test.ts modules/tasks/test/secfix6-*.test.ts modules/core/test/secfix6-recovery-rate.test.ts modules/context/test/secfix6-family-circle.test.ts` (databasetestene krever embedded Postgres som ikke-rot-bruker). Systemflytene: `pnpm test:system modules/system/test/flows/core/xx-01.flow.test.ts` (og `ch-01`, `ch-02`, `sys-selfcheck`) som OS-brukeren `postgres`.
