# WP-I2 Connector-SDK, fullføring (D-472 videreført) - runbook

**Status: I2a er bygget og enhetstestet, men ingenting er `VERIFIED`: ingenting er kjørt mot en ekte leverandør, ingenting er kjørt på NAS, og ingen leverandørdokumentasjon er lest i dette arbeidet.** `real_transport`-broen er `BUILT_UNWIRED` (utvikler- og CI-verktøy: ingen produksjonskode importerer den; den kjører som test-port mot embedded Postgres). Testinngangen og broen importeres ikke av produksjonskode: filene ligger i api-bildet fordi `infra/local/api.Dockerfile` kopierer `modules/`, men er aldri importert, og hovedinngangen er låst uten dem av `test/testing-split.test.ts`. Gjeldsseksjonen i Integrasjonssenteret er `WIRED` bak `JARVIS_CONNECTOR_DEBT_SECTION` (AV som standard, dermed `DORMANT`). Vakthardingen er `WIRED` som CI-port. Leverandørdokumentasjon og live smoke er `BLOCKED_EXTERNAL` (I2-DOC, §7).

Denne filen er ÉN fil; hver økt i WP-I2 legger sin del til. I2a har skrevet §1-§9. Det som hører til I2b (fulle manifester og tabellen over alle 58 bygde/backlog-connectorer) og I2c (delt verktøyliste mellom `main.ts` og SDK-et) står i §10 som `NOT_BUILT` til de øktene har lagt til sitt. Forgjengeren er `docs/runbooks/WPI_CONNECTOR_SDK.md` (manifest, kit, vakt, gjeldsmodell); statuslinjene der er oppdatert for I2a.

Kilder i repoet: D-472 (WP-I), D-489 (WP-T1, `JARVIS_TOOL_REQUEST_DIGEST`), D-41 (eier-connectorenes kapabilitet), D-64 (Core-vs-Adapter-porten), D-392 (utfall ukjent ved tidsavbrudd), D-396 (ingen fake-eksport i produksjonsgrafen), `docs/runbooks/WPI_CONNECTOR_SDK.md`, `docs/runbooks/WPMC6A_CONNECTIONS.md`.

## 1. Status i ett blikk

| Del | Status | Bevis |
|---|---|---|
| `real_transport`-bro: `createRealTransportBridge`, `ProviderWorld`, `scaleDefinitions`, modulprivat merking av adapteren (kun `src/testing.ts` eksporterer broen, aldri hovedinngangen) | `BUILT_UNWIRED` (dev/CI) | `modules/connector-sdk/src/contract/real-transport.ts`, `test/real-transport/bridge-safety.test.ts` (inkl. feiloversettelsen gren for gren), `bridge-process-state.test.ts` (global `fetch`/`console` per prosess, én bro om gangen), `bridge-egress.test.ts` (vert, skjema og port), `bridge-compensation.test.ts` (kompensasjon provisjonerer ikke på nytt; forsinkelse etter effekt gjelder bare skriving) |
| GitHub gjennom broen (ekte `GithubTransport`, ekte `ToolGateway`, embedded Postgres, falsk leverandør) | `BUILT_UNWIRED`; kjører i `pnpm test` | `src/contract/worlds/github-world.ts`, `test/real-transport/github.real.contract.test.ts`, `test/real-transport/worlds.test.ts` (ren: verdenens tilstandsskifter) |
| Cloudflare gjennom broen | `BUILT_UNWIRED`; kjører i `pnpm test` | `src/contract/worlds/cloudflare-world.ts`, `test/real-transport/cloudflare.real.contract.test.ts`, `test/real-transport/worlds.test.ts` |
| Stripe gjennom broen | `NOT_BUILT` (§4.3) | - |
| Google Drive og Vercel gjennom broen | `NOT_BUILT`: transportene finnes, men begge har bare skeleton-manifester (kittet krever et fullt manifest; manifestbølgen er I2b) | - |
| Vakthardning 3a/3b/3c (21 regler) | `WIRED` som CI-port | `src/guard.ts`, `test/guard.test.ts`, `test/testing-split.test.ts` |
| Connector-gjeld i Integrasjonssenteret (siste seksjon `debt`) | `WIRED` bak flagg; AV = `DORMANT` | `apps/api/src/control-center/integration.ts`, `apps/api/test/wpi2a-connector-debt-section.test.ts`, `...-db.test.ts` |
| Fulle manifester for flere connectorer, tabellen over alle 58 | `NOT_BUILT` her (I2b) | - |
| Delt verktøyliste (`production-definitions.ts`-speilet) | `NOT_BUILT` her (I2c) | - |
| Leverandørdokumentasjon lest, live smoke | `BLOCKED_EXTERNAL` (I2-DOC, §7) | - |

**Flagg: ett nytt, `JARVIS_CONNECTOR_DEBT_SECTION` (`off` som standard).** Ingen ny tabell, rute, verktøy, side eller migrasjon. Én ny pakkeavhengighet: `apps/api` -> `@jarvis/connector-sdk` (kun hovedinngangen; `/testing` importeres aldri fra produksjonskode, låst av `test/testing-split.test.ts`).

## 2. Hva `proven` betyr (og ikke betyr), og hvordan broen er bygget

### 2.1 Definisjonen (ordrett)

> `proven` via broen betyr: den ekte transporten og den ekte gatewayen holder kontrakten mot en falsk leverandør modellert slik KODEN forutsetter, med flaggene i den oppgitte modusen.

`proven` betyr IKKE: at leverandøren oppfører seg slik (statuskoder, feltnavn, feilformer, paginering, rate-limit-signaler og forsinket konsistens er hentet fra transportkoden, ikke fra leverandøren); at leverandørdokumentasjonen er lest; at flaggene er slått på i drift (modusen står i hver rapport, §2.4); at ConnectionGate, organisasjonsvaktene eller organisasjons-credentials er prøvd (§2.5); eller at connectoren har en grønn dom (domen er `gaps` for begge, §4). **Ingenting er `VERIFIED`**: det krever en kjøring mot en ekte konto/sandbox (I2-DOC).

`proven` gis bare til en adapter med den modul-private branden (`src/contract/provenance.ts`); kun broen kaller `brandRealTransportAdapter`. En kopi av adapteren (spread, `Object.create`, `Proxy`, `Object.assign`) er `fake_from_manifest`. Kittets egen CLI (`report.ts contract <id>`) bruker fakeen og gir derfor alltid `modelled`; `real_transport`-resultatene kommer kun fra vitest-filene under `test/real-transport/`.

### 2.2 Hva som er ekte og hva som er falskt

| Ekte (samme kode som i produksjon) | Falsk |
|---|---|
| Produksjonens `ToolDefinition`-er (samme fabrikk som `productionConnectorDefinitions`), transportklassen (`GithubTransport`, `CloudflareTransport`), `ToolGateway` (policy, ledger `tool_executions`, revisjon `audit_events`, klasse D-kjeden, eier-binding av credential, idempotens), `PolicyGateway`, `KillSwitch`, `OwnerControls` (varig frys/tilbakekall), embedded Postgres med RLS-rolle | KUN leverandøren (`ProviderWorld`: en lokal server som holder tilstand, teller effekter og kan injisere feil) og credential-verdien (en syntetisk, ikke-leverandørformet kanarifugl som aldri skal vises i revisjon, logg, varsel eller svar) |

Broen er en oversetter (identitet inn, gateway-resultat ut) pluss en endepunkt-for-endepunkt-avlytting av global `fetch` (transportene kaller `guardedFetch`; ingen injisert fetch finnes). Den implementerer INGEN gateway-logikk: idempotens, autoritet, pause, tilbakekall, klasse D, evidens og revisjon er det den ekte gatewayen gjør. En sjekk den ekte koden ikke holder FEILER (et funn); den svekkes aldri.

Produksjonsfabrikken finnes i to former. `productionConnectorDefinitions()` på hovedinngangen tar INGEN argumenter, så en produksjonskaller kan ikke legge en transport eller et flagg inn i definisjonene. Varianten med innsprøyting (`productionConnectorDefinitionsWith({ transports, cloudTransports, cloudflareMutationZones, classCExtensions })`, `src/contract/production-definitions-with.ts`) eksporteres BARE fra `./testing` og brukes av broen og oppskriftene. Uten valg gir de to nøyaktig samme definisjoner: en test holder dem like felt for felt og låser at hovedinngangen gir byggerne tomme oppsett, men en ny verktøyfamilie må føres inn begge steder (`DEFERRED`: speilrisikoen mellom dem er uendret). At hovedinngangen ikke eksporterer varianten er låst av `test/production-definitions-surface.test.ts` (kjøretidsdelen; at funksjonen ikke tar argumenter håndheves bare av `tsc`).

### 2.3 Avvik fra produksjon (alle listes i `bridge.deviations`)

| Avvik | Produksjon | Bro | Hvorfor |
|---|---|---|---|
| `timeout_ms` per handling | typisk 25 000 / 45 000 ms | 1 000 ms | gatewayen bruker ekte timere, kittet en virtuell klokke; kittets fristfeil (T x 10) må slå ut mot en liten ekte frist |
| `rate_limit_per_minute` per handling | 10 / 30 / 5 | 1 000 000 | kittet gjør hundrevis av kall mot samme handling |
| Falsk GitHub: `Retry-After` på 429/500 | (leverandøren) | `0` | transporten leser headeren som sekunder x 1000 og venter da 0 ms; uten headeren ville dens egen reservetid (0,5 s + 1 s) overskredet den skalerte 1 s-fristen og gjort hver 429/500 til et tidsavbrudd - en artefakt av skaleringen, ikke av produksjonskoden. Ukjent hvordan en ekte leverandør formaterer headeren (`NOT VERIFIED`) |
| Falsk Cloudflare: `Retry-After` på 429/5xx | (leverandøren) | `0.001` | samme grunn; transporten bruker reservetiden når headeren ikke er et positivt tall, så verdien er satt til 1 ms og ikke `0` |
| GitHub- og Cloudflare-oppskriften: `auth_strength` for ALLE identiteter | følger den enkelte økten | `signed` | Cloudflares skrivehandlinger og `github.delete_branch` (siden WP-SECFIX6) har `step_up_required`; med `signed` utøves step-up-sperren aldri av kittet, og `proven` dekker derfor IKKE step-up for noen av de to (heller ikke nektelsen av en for svak økt). For GitHub viser en egen test (`bridge-safety.test.ts`) at en `active` økt nektes `delete_branch` uten leverandørkall |

De to første radene beregnes av broen ved å sammenligne mot produksjonsfabrikken; de tre siste er SELVRAPPORTERT av verdenen (`ProviderWorld.deviations`) og oppskriften (`BridgeRecipe.deviations`) og settes inn i `bridge.deviations` i den rekkefølgen (skalert felt, verdenens, oppskriftens). Broen kan ikke oppdage et avvik en ny verden eller oppskrift utelater; nye verdener og oppskrifter må selv oppgi sine.

Alt annet i definisjonen er sjekket LIK produksjonsfabrikken (`productionShapeProblems`); broen nekter ellers å starte (`definition_not_production:*`).

### 2.4 Gateway-modus (flaggene i hver kjøring)

| Modus | T1 `requestDigestMode` (`JARVIS_TOOL_REQUEST_DIGEST`) | Klasse C-pipeline (`JARVIS_CLASS_C_PIPELINE`) | Klasse D-pipeline | Hva modusen beskriver |
|---|---|---|---|---|
| `default` | `off` | ikke satt | `enforce` (alltid på) | produksjon med ALLE flagg AV, slik `apps/api/src/main.ts` konstruerer gatewayen |
| `strictest` | `enforce` (nøkkelkrav og nyttelast-digest) | `enforce` med standardadapterne, pluss klasse C-utvidelsene (lesehandlinger for readback) | `enforce` | hva som MÅ slås på i drift før `proven` beskriver drift |

Modusen settes som gateway-OPTIONS (aldri prosess-miljø), så resultatet er det samme uansett hvor testen kjøres. Forskjellen mellom de to kolonnene i §4 er nøyaktig hva eieren vinner ved å slå flaggene på.

### 2.5 Ikke med i broen (`NOT_BUILT`, ikke stille utelatt)

- ConnectionGate (MC6a, `connection_unavailable`), organisasjons-skrivevakten og organisasjons-credentials (hemmelighetene per organisasjon). Broens gateway er konstruert uten dem, som `main.ts` gjør når flaggene ikke gjelder; en `proven` sier ingenting om dem.
- `InfraExecutionGate` (Cloudflare-mutasjonssoner settes i produksjon av `main.ts`; broen gir kun den ene sandbox-sonen til produksjonens `parameterAuthorizer`).
- GitHubs rate-limit-kontroller (D-97, `GithubRateLimitController`): transporten konstrueres uten den, og verdenen sender ingen `x-ratelimit-*`-headere eller 403-varianter.
- Ekte forsinket konsistens, paginering utover det transporten leser (`result_info.total_pages`), og ekte feilkoder.

### 2.6 Sikkerhetsrekkverk i broen

- Broen NEKTER å starte (`RealTransportRefusedError`) når: gatewayen ikke er NØYAKTIG klassen `ToolGateway` (`gateway_not_real`: en subklasse, som kan overstyre `execute`, en `Proxy`, en instans med egne egenskaper som skygger en metode og et objekt som utgir seg for en gateway nektes), kanarifuglen er for kort (`canary_too_short`), ingen transportklasser er oppgitt (`no_transport_classes`), en oppgitt klasse ikke står i den faste listen over produksjonsklasser (`transport_class_not_allowed`), verdenen ikke har verter (`world_without_hosts`), en definisjon avviker fra produksjon utover §2.3 (`definition_not_production:*`) eller ikke er registrert i gatewayen (`definition_not_registered:*`), transporten ikke er en NØYAKTIG instans av en av de oppgitte klassene (ikke en subklasse, ikke en `Proxy`, og uten egne egenskaper som skygger en metode; `transport_not_production:*`), en manifesthandling mangler (`action_not_registered:*`) eller mangler eksempelparametre (`sample_parameters_missing:*`).
- Listen over produksjonsklasser (`PRODUCTION_TRANSPORT_CLASSES` i `real-transport.ts`) er fast og inneholder `GithubTransport` og `CloudflareTransport`. En ny transportklasse (Stripe, Google Drive, Vercel, ...) må legges til der, i produksjonskoden og som en egen, vurdert endring: kalleren kan bare velge en delmengde av listen, og en klasse utenfor den (en åpen eller utvidet liste) gir `transport_class_not_allowed`. Sjekken gjøres ved oppbygging og stenger de kjente måtene å få merket `real_transport` uten en ekte gateway og en ekte produksjonstransport (stub-gateway, gateway-subklasse, vilkårlig transportklasse, `Proxy`, overstyrte metoder på en instans). Den er ikke en sikkerhetsgrense mot kode som vil omgå den (endre klassens prototype, bytte metoder etter at broen er bygd, eller gi en ekte instans falske avhengigheter); det avgjøres i review.
- Utgående forespørsler avlyttes per ENDEPUNKT. Verdens verter skrives `vert` (= `https` på port 443) eller `vert:port` (= `https` på den porten), og vert og port sammenlignes slik `URL` normaliserer dem (liten bokstav, standardporten utelatt): `https://API.GITHUB.COM/` er det registrerte endepunktet, mens en annen vert (også en som ligner: ekstra prefiks eller suffiks), `http:` eller en annen port ikke er det. En forespørsel til et uregistrert endepunkt kastes (`real_transport_bridge_unregistered_host:<etikett>`, der etiketten er verten for `https` på standardporten og ellers skjema og port også, aldri sti, søk eller brukerinfo) og føres som brudd i `bridge.violations()` (testene feller på dem); en forespørsel til en registrert vert verdenen ikke kjenner en rute for, telles som `unhandled`. Grenser i sammenligningen: en vert med punktum på slutten er et annet endepunkt (nektes), brukerinfo i URL-en (`bruker@vert`) regnes ikke med, og IPv6-adresser som vertsoppføring er ikke dekket av testene. Mens avlyttingen står (se neste punkt) går ingen `fetch` ut av prosessen: verdens verter er leverandørens vertsnavn (transportene hardkoder dem), men svaret kommer fra verdenen. Dette gjelder KUN global `fetch` og KUN mens minst én flight er aktiv; annen utgang (`node:http`, egne sockets) avlyttes ikke.
- Global `fetch` og `console` finnes én gang per PROSESS, så broen holder ÉN original av hver og én teller for alle flighter (modulnivå, ikke per bro): originalene tas når den første flighten starter og settes tilbake først når den siste er ferdig, uansett start- og sluttrekkefølge og uansett om en flight feiler. Flere broer kan finnes samtidig, men bare ÉN kan ha flighter oppe av gangen: en andre bro nektes (`real_transport_bridge_concurrent_flight`) før noe globalt røres, så to broer må kjøre etter hverandre i samme prosess. To flighter i SAMME bro virker som før. Mens minst én flight er aktiv kastes et `fetch`-kall som ikke hører til en aktiv flight i broen (utenfra, eller fra en flight som er ferdig) (`real_transport_bridge_fetch_outside_flight`), føres som brudd (`outside_flight ...`) og når verken verdenen eller den ekte originalen. Når den SISTE flighten er ferdig settes den ekte `fetch` tilbake: et etternølende kall etter det (for eksempel en timer som fyrer sent) går til den ekte originalen og føres IKKE som brudd (låst av en test). Broen hører derfor bare hjemme i test og CI, med en syntetisk credential.
- Kanarifuglen bygges ved kjøring (`canary-i2a-<tilfeldig hex>`), er ikke leverandørformet, og lekkasjesjekkene leter etter den (og etter hemmelighetsformene) i revisjon, logg og varsler.

### 2.7 Slik kjører du den

```
pnpm exec vitest run modules/connector-sdk/test/real-transport     # krever embedded Postgres (kjør som en ikke-privilegert bruker)
```

Matrisen skrives til testloggen i formen `# <connector> [<modus>] adapter_kind=real_transport passed=.. failed=.. skipped=..` etterfulgt av én linje per sjekk (`PASS`/`FAIL`/`SKIP`, nivå, id, kittets egen detaljtekst) og en `ACCEPTANCE`-linje. Resultatene er FESTET i testene (nøyaktig hvilke sjekker som feiler og hvor mange brudd): retter noen av funnene i §4, går testen rød i riktig retning og tallet skal ned, aldri opp uten at et funn er forklart.

## 3. Den falske tjenerens kilde-sitater

Hver rute og hvert svarfelt i `ProviderWorld`-ene er hentet fra hva TRANSPORTEN leser eller sender; ingen leverandørfakta er gjettet. Linjenumrene er målt mot `459a71ba` (transportfilene er uendret i I2a). Flytter de seg: søk på `case "<handling>"` (GitHub) eller metodenavnet (Cloudflare). Der transporten kun sjekker `response.ok` har leverandøren ingen tilstand; statuskoder utover det transporten leser er nøytrale (2xx). **Alt under er «slik koden forutsetter» (`NOT VERIFIED` mot leverandøren).**

### 3.1 GitHub (`modules/tool-gateway/src/live-transports.ts`, `GithubTransport`)

Felles: vert `api.github.com`, base `/repos/{repo}` (l.1882); headere `authorization: Bearer`, `accept`, `user-agent`, `x-github-api-version: 2022-11-28` (l.1798-1806, l.1652); suksess = `response.ok` (l.1749); retry på 429/500/502/503/504 (l.1653) høyst 3 forsøk, kun når metoden er retry-sikker (l.1781, l.1654); `Retry-After` tolkes som sekunder x 1000 (l.1789-1791); feilmeldingen bygges av feltet `message` i feilkroppen (kuttet til 200 tegn, l.1707-1715, l.1782-1785) og, KUN når klasse C-pipelinen er `enforce`, også `errors[].message` (l.1681-1694, l.1787); `main`/`master`/`production` nektes av transporten for `create_branch`/`delete_branch` (l.1657, l.1997, l.2183), så verdenen ser aldri det kallet.

| Handling | Forespørsel transporten sender | Svarfelt transporten leser | Transport (l.) |
|---|---|---|---|
| `read_issues` | `GET /issues?state=open&per_page=20` | `number`, `title`, `updated_at`, `pull_request` | 1891-1896 |
| `read_repo_meta` | `GET /repos/{repo}` | `full_name`, `description`, `updated_at`, `default_branch` | 1897-1902 |
| `list_branches` | `GET /branches?per_page=100` | `name`, `commit.sha`, `protected` | 1903-1907 |
| `get_branch` | `GET /branches/{b}` | `name`, `commit.sha`, `protected` | 1908-1913 |
| `get_commit` | `GET /commits/{ref}` | `sha`, `html_url`, `commit.message`, `commit.author.name`, `commit.author.date` | 1914-1919 |
| `list_pull_requests` / `get_pull_request` / `update_pr` | `GET /pulls?state=..&per_page=50`, `GET /pulls/{n}`, `PATCH /pulls/{n}` (`title`, `body`, `state`) | PR-sammendrag: `number`, `title`, `state`, `draft`, `head.ref`, `head.sha`, `base.ref`, `html_url`, `merged`, `mergeable`, `mergeable_state` | 1920-1931, 2023-2035, 1837-1854 |
| `list_workflow_runs` / `get_workflow_run` | `GET /actions/runs?per_page=20[&branch][&status]`, `GET /actions/runs/{id}` | `workflow_runs[]` / objekt: `id`, `name`, `status`, `conclusion`, `head_sha`, `head_branch`, `html_url`, `created_at` | 1932-1958 |
| `list_workflow_jobs` | `GET /actions/runs/{id}/jobs` | `jobs[]`: `id`, `name`, `status`, `conclusion`, `started_at`, `completed_at`, `steps[]` (`name`, `status`, `conclusion`, `number`) | 1959-1972 |
| `get_issue_comment` (kun med klasse C-utvidelsene, readback i `strictest`) | `GET /issues/comments/{id}` | `id`, `issue_url` (slutter på `/issues/{n}`), `html_url`, `body` | 1974-1991 |
| `create_branch` | `POST /git/refs` `{ref: "refs/heads/{b}", sha}`; ved 422 hvis `message` treffer `already exists` (l.2012): `GET /git/refs/heads/{b}` | `object.sha` | 1994-2022 |
| `comment_on_issue` | `POST /issues/{n}/comments` `{body}` | `id`, `html_url` | 2036-2043 |
| `set_labels` | `PUT /issues/{n}/labels` `{labels}` | `[].name` | 2044-2051 |
| `request_reviewers` | `POST /pulls/{n}/requested_reviewers` `{reviewers}` | `requested_reviewers[].login` | 2052-2058 |
| `create_issue` | `POST /issues` `{title, body?}` | `number`, `html_url` | 2059-2065 |
| `update_issue` | `PATCH /issues/{n}` | `number`, `state`, `html_url` | 2066-2078 |
| `rerun_workflow_run` | `POST /actions/runs/{id}/rerun` eller `/rerun-failed-jobs`, tom kropp | kun `response.ok` | 2079-2085 |
| `cancel_workflow_run` | `POST /actions/runs/{id}/cancel`, tom kropp | kun `response.ok` | 2086-2090 |
| `create_pr` | `POST /pulls` `{title, head, base, body?}`; ved 422: (klasse C `enforce`) `GET /pulls?state=open&head={eier}:{gren}&base={base}` på HVER 422, ellers kun når `message` treffer `already exists` | `number`, `html_url`; oppslaget: `[0].number`, `[0].html_url` | 2093-2141 (oppslag 2116-2131, 2132-2138) |
| `dispatch_workflow` | `POST /actions/workflows/{id}/dispatches` `{ref, inputs?}` | kun `response.ok` | 2142-2151 |
| `merge_pr` | `PUT /pulls/{n}/merge` `{merge_method, sha?}`; ved 405: `GET /pulls/{n}` | `sha`, `merged`, `message`; ved 405: `merged`, `merge_commit_sha` | 2154-2180 (405: 2171-2177) |
| `delete_branch` | `DELETE /git/refs/heads/{b}` | kun `response.ok` | 2181-2188 |

Verdenens feilformer er `{message: "fault: ..."}` med 401/429/500/404/422 (transporten leser `message`); `Retry-After: 0` på 429/500. **Forutsetninger transporten selv merker som ikke bekreftet (`NOT VERIFIED` mot GitHub):** 422 `already exists`-formen for `create_branch` (l.2012); at duplikat-PR kommer som 422 med `errors[].message` (transportens egen kommentar, l.2111-2115, kaller formen ANTATT); at 405 brukes for «ikke mergeable»/«allerede merget» (l.2166-2170). Verdenen bruker nøyaktig disse formene fordi koden forutsetter dem.

### 3.2 Cloudflare (`modules/tool-gateway/src/cloudflare-transport.ts`, `CloudflareTransport`)

Felles: vert `api.cloudflare.com`, base `/client/v4` (l.58); ett kall i `call()` (l.297-341): `authorization: Bearer`, `accept: application/json`, `content-type` ved kropp, `redirect: "reject"` (l.310-319); suksess krever `response.ok`, gyldig JSON, `success === true` og `result` i kroppen (l.322-327), `result_info` leses som objekt med `total_pages` i `paged` (l.329-330, l.343-353); feilkonvolutt `errors[0].code` (tall) og `.message` (l.110-118); retry på 429/5xx for lesing og kun 429 for mutasjon (l.333), høyst 3 forsøk (l.60), `Retry-After` via `Number()` (>0 gir min(x 1000, 10 000 ms), ellers 500 ms x 2^(n-1), l.336-337, l.61-62). Alle sone-handlinger leser først `GET /zones/{z}` for `name` og `account.id` (l.356-369, cachet 5 min).

| Handling | Forespørsel transporten sender | Svarfelt transporten leser | Transport (l.) |
|---|---|---|---|
| `check_token` | `GET /accounts/{a}/tokens/verify`, ellers `GET /user/tokens/verify` | `result.id`, `status`, `expires_on`, `not_before` | 414-430 |
| `list_zones` / `get_zone` | `GET /zones?account.id=&page=&per_page=50`, `GET /zones/{z}` | `id`, `name`, `status`, `paused`, `type`, `account.id`, `account.name`, `plan.name`, `name_servers[]` | 432-448, 223-232 |
| `list_dns_records` / `find_dns_records` | `GET /zones/{z}/dns_records?type=&name.exact=&page=&per_page=100` | `id`, `type`, `name`, `content`, `ttl`, `proxied`, `comment`, `priority`, `data`, `created_on`, `modified_on` | 451-466, 248-257 |
| `get_dns_record` | `GET /zones/{z}/dns_records/{r}` (404 gir «finnes ikke») | samme postfelt | 468-475 |
| `get_ruleset` | `GET /zones/{z}/rulesets/phases/{fase}/entrypoint` (404 gir «finnes ikke») | `id`, `name`, `phase`, `version`, `last_updated`, `rules[]` (`id`, `ref`, `action`, `expression`, `description`, `enabled`, `version`, `last_updated`, `ratelimit`; øvrige felt bevares) | 477-483, 171-192, 214-221 |
| `get_zone_setting` / `list_zone_settings` | `GET /zones/{z}/settings/{id}` | `id`, `value`, `editable`, `modified_on` | 485-504, 259-263 |
| `list_account_members` | `GET /accounts/{a}/members` | `id`, `status`, `user.email`, `user.two_factor_authentication_enabled`, `roles[].name` (e-post maskeres av transporten; verdenen har ingen e-post) | 506-515 |
| `list_account_roles` | `GET /accounts/{a}/roles` | `id`, `name`, `description` | 517-522 |
| `list_api_tokens` | `GET /accounts/{a}/tokens` | `id`, `name`, `status`, `issued_on`, `modified_on`, `expires_on`, `not_before`, `last_used_on` | 524-533 |
| `list_audit_logs` | `GET /accounts/{a}/logs/audit?since=&before=[&limit=]` (begge tidsparametre sendes alltid, l.544-547) | `id`, `action.time`, `action.type`, `action.result`, `resource.type`, `resource.id`, `resource.product`, `actor.type`, `zone.name` | 535-564 |
| `create_dns_record` | forhåndsoppslag som `find_dns_records`, så `POST /zones/{z}/dns_records` `{type, name, content, ttl, proxied?, priority?, comment?}` | `result` = DNS-post | 568-591 |
| `update_dns_record` | `GET /zones/{z}/dns_records/{r}`, så `PATCH` (kun endrede felt) | `result` = DNS-post | 593-619 |
| `delete_dns_record` | `DELETE /zones/{z}/dns_records/{r}` | `result.id` | 621-627 |
| `create_waf_rule` | entrypoint-oppslag, så `POST /zones/{z}/rulesets/{id}/rules`, eller uten entrypoint `POST /zones/{z}/rulesets` `{name: "default", kind: "zone", phase, rules: [regel]}` | `result` = ruleset med `rules[]` | 659-678 |
| `update_waf_rule` | entrypoint-oppslag, så `PATCH /zones/{z}/rulesets/{id}/rules/{rid}` (hele regelen) | `result` = ruleset | 680-708 |
| `delete_waf_rule` | entrypoint-oppslag, så `DELETE /zones/{z}/rulesets/{id}/rules/{rid}` | kun konvolutten | 710-721 |
| `update_zone_setting` | `PATCH /zones/{z}/settings/{id}` `{value}` | `result` = innstilling | 725-730 |
| `purge_cache` | `POST /zones/{z}/purge_cache` (én velger) | `result.id` | 732-738 |

Verdenens egne valg (nøytrale, ikke leverandørfakta): alle vellykkede svar er 200 (transporten godtar enhver 2xx), feil er 400/401/404/429/500 med nøytrale tall som kode (9001-9006; transporten bruker dem kun som tekst), `result_info` har `page`, `per_page`, `total_pages`, `count`, `total_count`. **Forutsetninger transporten selv bærer (`NOT VERIFIED` her):** at audit-logg v2 krever både `since` og `before` (transportens kommentar l.544 sier «verifisert 2026-10-09»; ikke gjenverifisert i I2a); at en rulesets-kropp har formen over; at `Retry-After` er hele sekunder.

`snapshot()` er INNHOLDSBASERT: leverandørtildelte id-er (post-, regel- og ruleset-id) er ikke del av tilstanden, fordi manifestets rollback selv sier at en gjenopprettet ressurs får ny id. Uten dette kunne en sletting aldri vises rullet tilbake. Rekkefølgen på DNS-poster er mengdesemantikk (sortert); regler beholder rekkefølgen (den har betydning).

### 3.3 Det verdenene IKKE modellerer

- Workflow-handlingene `rerun`, `cancel` og `dispatch` har ingen leverandørtilstand (transporten sjekker bare `response.ok`): leverandøren teller en akseptert forespørsel som effekt, men `snapshot()` endres ikke, så `recovery.rollback_restores_state` er TRIVIELT sann for dem. Rapporten sier det; det er ikke rollback-bevis.
- Cloudflare-medlemmers e-postmaskering (ingen e-post-fixtures), `POST /zones/{z}/rulesets` for andre faser enn de to kittet kjenner, og kontoeide versus brukereide tokens (kun kontoformen modelleres).
- Alt i §2.5.

## 4. Resultater: 27 sjekker, per connector og modus

Rapporten har 27 sjekker (R = nivå R, A = nivå A). Alle kjøringer har `adapter_kind=real_transport`, 0 hoppet over.

| Connector | Modus | Bestått | Feilet | Dom (Appendiks B) |
|---|---|---|---|---|
| GitHub | `default` | 18 | 9 | `gaps` |
| GitHub | `strictest` | 19 | 8 | `gaps` |
| Cloudflare | `default` | 19 | 8 | `gaps` |
| Cloudflare | `strictest` | 19 | 8 | `gaps` |
| Stripe | - | - | - | `NOT_BUILT` (§4.3) |

### 4.1 Sjekkene som feiler (antall brudd), med nøytral klassifisering

Bestått i alle fire kjøringene: `manifest.valid`, `manifest.adapter_matches`, `manifest.secret_scan`, `read.returns_data`, `trust.labelling`, `trust.injection_is_data`, `errors.taxonomy`, `timeout.abort`, `revoke.and_reauth`, `data.delete_semantics_declared`, `params.validated_before_provider`, `evidence.before_after`, `timeout.after_effect_unknown_not_replayed`, `authority.tenant_isolation`, `authority.delegated`, `classd.chain_and_notification`, `control.pause_blocks_all` (17 sjekker). I tillegg består `idempotency.distinct_keys_distinct_effects` for GitHub, `recovery.rollback_restores_state` for Cloudflare og `idempotency.required_key_enforced` for GitHub `strictest` og begge Cloudflare-modi (17 + 1 = 18 for GitHub `default`, 19 for GitHub `strictest`, 19 for Cloudflare).

| Sjekk | Nivå | GitHub default | GitHub strictest | Cloudflare default | Cloudflare strictest | Klasse |
|---|---|---|---|---|---|---|
| `health.degrades_and_recovers` | R | feil (2) | feil (2) | feil (2) | feil (2) | R |
| `redaction.no_secret_shapes` | R | feil (10) | feil (10) | feil (14) | feil (14) | R/K |
| `audit.no_secret_values` | R | feil (1) | feil (1) | feil (1) | feil (1) | R/K |
| `idempotency.same_key_one_effect` | A | feil (1) | feil (1) | feil (2) | feil (2) | R |
| `idempotency.distinct_keys_distinct_effects` | A | bestått | bestått | feil (4) | feil (4) | K |
| `idempotency.required_key_enforced` | A | feil (8) | bestått | bestått | bestått | T1 |
| `idempotency.key_reuse_other_payload` | A | feil (14) | feil (1) | feil (3) | feil (2) | T1/R |
| `timeout.before_effect_applies_nothing` | A | feil (13) | feil (13) | feil (8) | feil (8) | K |
| `errors.write_5xx_is_outcome_unknown` | A | feil (12) | feil (12) | feil (12) | feil (12) | K (WP-SECFIX32: restene er idempotente handlinger, der samme nøkkel bevisst kan kjøres igjen) |
| `recovery.rollback_restores_state` | A | feil (2) | feil (2) | bestått | bestått | M |

Klasser (nøytrale; detaljer med fil:linje går til arkitekt i I2a-rapporten, ikke hit):
- **R** = funn i ekte kode (transport eller gateway): kontrakten avdekker en egenskap koden ikke har. Sjekken er ikke svekket. Mekanisme og fil:linje går til arkitekt i I2a-rapporten (ikke i dette dokumentet); rettelsen er en egen WP.
- **K** = kontrakten (kittet) er strengere enn det en ekte gateway kan vite, eller enn transportens bevisste design (Cloudflare-transportens innholds-idempotens og D-392-regelen om ukjent utfall etter tidsavbrudd er bevisst design). Avgjøres som egen beslutning: kontrakten justeres, eller kjøretiden endres.
- **T1** = krever et flagg i drift: nøkkelkrav og nyttelastsammenligning håndheves først med `JARVIS_TOOL_REQUEST_DIGEST=enforce` (D-489). Forskjellen mellom `default` og `strictest` for disse to sjekkene er hele gevinsten ved flagget. Cloudflares nøkkelkrav består også i `default`, fordi klasse D-pipelinen krever nøkkel uavhengig av T1.
- **M** = modelleringsgrense i manifest/kompensasjon: kompensasjonen for `create_issue` og `create_pr` er «lukk», ikke en gjenoppretting til før-tilstanden.
- **R/K for redigering og revisjon**: kjente avvik i gatewayen, pinnet i `EXPECTED_FAILURES` (antall brudd per sjekk og antall funn i revisjonen er festet i testene), utbedres i en egen pakke. Detaljer går til arkitekt i I2a-rapporten, ikke hit.
- **Avstemming av en `failed`-rad**: en `failed`-rad i verktøyjournalen (`tool_executions`) har ingen avstemmingssti: `/tool-ledger/resolve` tar bare rader som venter på en avgjørelse (`reserved`, `unverified`, `unknown_outcome`, `needs_resolution`), aldri `failed`. Det hører til gateway-pakken som tar de øvrige funnene i denne tabellen; I2a rører det ikke.

### 4.2 Akseptanse (Appendiks B), festet i testene

Begge connectorer har dom `gaps`. `proven` (7 for GitHub, 8 for Cloudflare, i begge modi): `R.injection_classification`, `R.delete_revoke_reauth`, `A.authority_target_resolution`, `A.param_validation_state_readback`, `A.before_after_evidence`, `A.classd_snapshot_notification`, `A.pause_revoke_kill_switch`, og for Cloudflare `A.rollback_or_documented_recovery`. `gap` (begge): `R.docs_checked`, `R.fake_adapter_contract_tests`, `R.audit_without_secret_values`, `R.health_retry_breaker_runbook`, `A.all_level_r`, `A.idempotency_replay`, og for GitHub `A.rollback_or_documented_recovery`. `not_proven` (begge, krever live): `R.live_read_smoke`, `A.live_reversible_action_smoke`. **Ingen av dem er `VERIFIED`, og ingen av dem har en dom bedre enn `gaps`.** EV-18-porten (beviste connectors; se raden EV-18 i `docs/CLOSURE_MATRIX_HF1_HF2.md`) er derfor ikke oppfylt av I2a; hvordan porten leser beviset er EV18b.

### 4.3 Stripe: `NOT_BUILT`

`finance_stripe.*` er ikke en HTTP-`ToolTransport` mot Stripe. Den er `StripeFinanceTransport(financeService)` (`modules/finance/src/stripe-tool-transport.ts`, koblet i `apps/api/src/main.ts`): en DB-bundet domenetjeneste der Jarvis eier intensjon, idempotens, journal og avstemming (D-109) og som igjen kaller `StripeTransport` (`modules/finance/src/stripe-transport.ts`). Å gjøre den `real_transport` krever (1) en `StripeWorld` som modellerer det `StripeTransport` forutsetter (siteres som i §3), (2) en ekte `FinanceService` mot embedded Postgres med finansmigrasjonene og tenant-oppsett (finansdomenet er ikke I2a sitt), og (3) en gateway koblet som i produksjon. Byttet: en `stripe`-oppskrift i `test/real-transport/` etter mønster av `github-recipe.ts`. Inntil da er kit-beviset for Stripe `modelled` (CLI: `contract stripe` gir 26 bestått + 1 begrunnet hopp-over, `fake_from_manifest`).

### 4.4 Google Drive og Vercel: `NOT_BUILT`

`GoogleDriveTransport` og `VercelTransport` finnes (`live-transports.ts`), men begge har bare skeleton-manifester, og kittet trenger et fullt manifest. Fulle manifester er I2b (D-41-radene for dem finnes). Når de finnes: lag en verden etter transportens forutsetninger (siteres som i §3) og en oppskrift som for GitHub. Ingen leverandørfakta skal gjettes; mangler et felt i transporten, er connectoren fortsatt skeleton.

## 5. Vakthardning (guard)

`GUARD_RULES` har nå 21 regler (var 18). De tre nye er `WIRED` som CI-port (`modules/connector-sdk/test/guard.test.ts`, `test/testing-split.test.ts`):

| Vakt | Hva | Måling |
|---|---|---|
| 3a `skeleton_baseline_grew` | `SKELETON_BASELINE` kan bare KRYMPE: en id i baselinen som ikke står i den frosne kopien (`src/manifests/skeleton-frozen.ts`, 48 id-er) feller vakten. En ny bygd connector må ha et fullt manifest. Å legge en id til i den frosne kopien krever en navngitt D-beslutning og en bevisst endring av pinnen i `guard.test.ts` (antall og sha256 over de sorterte id-ene) | pinnet; en konstruert vekst feller testen |
| 3b `test_evidence_unrelated` og `test_evidence_without_action` | for et fullt manifest: hver teststi må nevne connectoren (separator- og store/små-bokstavs-uavhengig), og for kategoriene `fake_adapter`, `contract` og `live_smoke` må minst én sti per kategori nevne minst én av manifestets handlinger. En fil som ikke kan leses som tekst er et brudd, aldri et stille hopp. En sti i en pakkes produksjonskilde (`apps`, `modules` eller `packages`, `<pakke>/src/`, også manifestkilden selv) er ikke testbevis, og hele kommentarlinjer teller ikke som nevn (begge under samme regel, `test_evidence_unrelated`; antallet regler er uendret). Kravet at `scopes_verified_against_docs: true` krever dato og referanse fantes allerede (`validate.ts`); guard-nivå-test lagt til | målt mot de tre fulle manifestene: 29 teststier, alle nevner connectoren; 8 av 29 nevner INGEN handling (Stripe 6, GitHub 1, Cloudflare 1), så handlingskravet gjelder per kategori og ikke per sti. `authority`, `recovery` og `security` er mekanismebevis og krever kun connector-navnet |
| 3c beregnede import-spesifikatorer | import-skanningen (`testing-split.test.ts`, TypeScript-parser) avviser en beregnet spesifikator (`import(` med uttrykk) i stedet for å la den passere, med en eksakt liste (på kalltekst, ikke filsti) over de to lovlige tilfellene i kodebasen. Det samme gjelder alias for `require`, lagret `createRequire`, `eval`/`new Function`, `eval`/`Function` brukt som verdi og element-tilgang med literal nøkkel (`obj["require"]`, `globalThis["eval"]`), `globalThis.eval`/`globalThis.Function` (også `global.`/`window.`/`self.`; kall, `new` og verdi) og `module.require` brukt som verdi | 1018 skannede produksjonskilder (utenom connector-sdk selv; tallet vokser og krymper med repoet, testen krever bare mer enn 300), 2 lovlige |

**Hovedinngangens egen importgraf** (`test/testing-split.test.ts`): grafen fra `src/index.ts` følges med samme TypeScript-parser (alle importformer, også `import "./x"` uten bindinger og `export ... from`; en relativ spesifikator som ikke løser seg til en kildefil er et funn, aldri et stille hopp). Ingen nåbar fil ligger i `src/contract/`, er `src/testing.ts` eller har en spesifikator til test-/harnesskoden (heller ikke via pakkens eget navn eller en relativ sti til `contract/`, `test/` eller `scripts/`), og ingen nåbar fil har en innlasting statisk analyse ikke kan avgjøre (beregnet spesifikator, `require`-alias, lagret `createRequire`, `eval`/`new Function`). Det er hovedinngangens grense mot harnessen; de andre pakkene dekkes av skanningen i 3c.

**Ærlige grenser:** et nevn beviser at filen HANDLER OM connectoren, ikke at den dekker noe (et vanlig ord som connector-id nevnes nesten overalt, og et nevn i en streng eller bak kode på samme linje teller; kommentarer etter kode på samme linje og kommentarer i filer som ikke er kode fjernes ikke); vakten sjekker at stien ikke ligger i en pakkes `src/`, ikke at filen faktisk er en test; runbook-innhold leses ikke av vakten (`DEFERRED`); `decision_ref_missing` sjekker at D-raden finnes, ikke at den sier det manifestet påstår. Importskanneren er et nett mot uhell, ikke en sandkasse: den dekker de vanlige formene, ikke alle måter å nå en modul eller kjøre kode på (for eksempel et alias av selve det globale objektet, `const g = globalThis; g.Function`, en destrukturerende TILORDNING `({ Function: F } = globalThis)`, refleksjon som `Reflect.get(globalThis, "Function")` og en dobbel kjede `globalThis.globalThis.Function`), så en villet omgåelse avgjøres i review, ikke av vakten.

## 6. Connector-gjeld i Integrasjonssenteret

### 6.1 Hva som er koblet

Integrasjonssenteret (`apps/api/src/control-center/integration.ts`) får en SISTE seksjon `debt` («Connector-gjeld (vedlikehold, auth-feil, synk og utfasing)») når flagget er PÅ. Seksjonen er ren LESING av eksisterende kilder: ingen skriving, ingen ny rute, ingen nye eksterne kall, ingen ny tabell. Den bruker `computeConnectorDebt`/`summarizeConnectorDebt` fra `@jarvis/connector-sdk` (hovedinngangen), og senteret kaller dem med de målingene det allerede har lest.

| Flagg | Verdi | Effekt |
|---|---|---|
| `JARVIS_CONNECTOR_DEBT_SECTION` | usatt, `off` eller alt annet enn eksakt `on` | seksjonslisten er NØYAKTIG `live, configured_other, not_configured, maintenance, jobs, backlog` (som WP-H0; samme tre lesninger med de samme spørringene; ingen ekstra spørring) |
| | eksakt `on` | de seks seksjonene uendret og i samme rekkefølge, pluss `debt` SIST. To lesninger får en ekstra spørring (§6.4) |

Flagget leses ved oppstart i `registerControlCenters` (api-prosessen) og står i `SERVICE_ENV.api`, den genererte `infra/local/docker-compose.yml` og `.env.example`. Det er bevisst IKKE i `CONTROL_FEATURE_FLAGS` (den listen er pinnet og gjelder feature-flaggene til de andre sentrene); konstanten `CONNECTOR_DEBT_SECTION_FLAG` bor i `integration.ts`.

### 6.2 Hva som måles, og når en faktor er «ukjent»

| Faktor | Kilde | Vindu | Målt når | Ellers |
|---|---|---|---|---|
| vedlikeholdstimer, hendelser (`incident`, `outage`), API-endringer (`api_change`) | `connector_maintenance_log` (migrasjon 077) gruppert per `connector_id, event_kind`, tenant-RLS | 30 døgn | journalen kunne leses | journalen nede: hele `debt` er ukjent |
| auth-feil | `audit_events` (`tool.failed`) gruppert per `tool_id, action, reason` og klassifisert med `classifyFailureReason` | 7 døgn (ikke 30; tallet heter `auth_failures_7d`, og modellen får `auth_window_days: 7`) | revisjonssporet lest, connectoren er ikke en modellleverandør, hver rad har en telling, og det finnes kall eller en helsemåling | ukjent (aldri «0 feil» uten måling) |
| synk-forsinkelse | `scheduler_state` via `jobState().lag_hours`; forventet intervall 24 t (daglig scheduler) | - | connectoren har en daglig synk-jobb med en måling (den STØRSTE forsinkelsen brukes) | ingen synk-jobb: `null`; ingen måling: ukjent |
| utfasingsrisiko | `CONNECTOR_API_FACTS.deprecation_no` | - | en dokumentert utfasing som ikke er markert løst (`deprecation_resolved`) gir kjent-høy | ellers ukjent (repoet kjenner ingen «ingen utfasing»-tilstand) |

**Journalen føres MANUELT** (verktøyet `run_rate.record_connector_maintenance`: `connector_id`, `event_kind`, `minutes`, `reason`, valgfri `occurred_at`; hendelsestypene er `incident`, `credential_rotation`, `api_change`, `manual_fix`, `upgrade`, `outage`, `other`, lik CHECK-regelen i migrasjon 077 og låst av en test mot `pg_get_constraintdef`). Modellen skiller en tom journal (`[]` = målt null) fra en journal som ikke kunne leses (`null` = ukjent). En tenant uten ført vedlikehold får derfor «målt 0 timer / 0 hendelser» for den connectoren, og med minst to målte faktorer gir det lav gjeld. Det er en egenskap ved modellen, og grunnen til at gjeldsnivået er et GROVT SORTERINGSVERKTØY for vedlikeholdsbudsjettet, ikke en dom. `DEFERRED` (ingen kodeendring): det finnes ingen egen «journalen er aldri tatt i bruk»-tilstand; dagens oppførsel er låst av testen «tom journal (lest, ingen hendelser) og ingen auth-feil gir lav gjeld på det som er målt - ikke ukjent» i `apps/api/test/wpi2a-connector-debt-section.test.ts`. Terskler (vedlikehold varsel fra 3 t og høy fra 8 t, hendelser 1/3, API-endringer 1/2, auth-feil 1/3, synk 1,5x/3x forventet intervall) er grove standarder, ikke kalibrert mot eierens egne data (`PARTIAL`). Vedlikeholdstersklene leses på URUNDEDE minutter (179 min er lav, 180 min varsel, 479 min varsel, 480 min høy; `review_for_retirement` følger nivået); bare timene som VISES er avrundet.

### 6.3 Hva seksjonen viser

- Ett punkt per vurdert connector: bygde connectorer som er konfigurert (helt eller delvis) eller har journalhendelser. Resten (ikke konfigurert og uten hendelser) telles i sammendraget («N bygde tilkoblinger er ikke vurdert»); backlog vurderes ikke.
- Rangert: høyest gjeld først, ukjent sist. Status per punkt: høy gjeld = `WARN` (aldri `FAIL`: gjeld er rådgivende), for lite målt = `UNKNOWN`, ellers `OK`. Seksjonens gulv er `UNKNOWN` når en kilde ikke kunne leses. Sammendraget klippes på 600 tegn, så hvilke kilder som ikke kunne leses («Kunne ikke leses: ...») står rett etter opptellingen og faller aldri bort.
- Faktaene er KUN connector-id, nivå, score og tall/minutter/timer (`debt_level`, `debt_score`, `measured_factors`, `unmeasured_factors`, `maintenance_hours_30d`, `incidents_30d`, `api_changes_30d`, `auth_failures_7d`, `sync_lag_hours`, `deprecation_documented`, `review_for_retirement`). Aldri `recorded_by`/`maintenance_owner`, aldri journalens `reason`, aldri feiltekst, aldri leverandørtekst. Elementets navn er connectorens statiske visningsnavn fra registeret (aldri tekst fra databasen). `review_for_retirement` er en oppfordring til å se på connectoren, ikke en beslutning.
- Journalhendelser ført på navn som ikke finnes i registeret telles i sammendraget («... er ikke regnet med»). Journalnavn knyttes til connector på samme måte som `maintenance`-seksjonen (registrert id, ellers verktøyets `tool_id`).
- Journalhendelser ført på en connector som finnes i registeret men IKKE er bygget (backlog) vurderes ikke som punkter, men telles i en egen setning i sammendraget («N journalhendelser (M min) står på connectorer som ikke er bygget (backlog) og er ikke regnet med»; samme 30-døgnsvindu og samme tall som `maintenance`-seksjonen viser). Slik går tallene på siden opp: det som er vurdert, det som står på ikke-bygde connectorer og det som står på ukjente navn er til sammen alt `maintenance`-seksjonen viser (låst av en test mot ekte Postgres). Setningen endrer aldri radene eller seksjonens status.
- **Overskriftsstatus (bevisst, et EIERPUNKT for aktivering):** et kontrollsenters samlede status er den verste blant seksjonene (FAIL > WARN > UNKNOWN > OK). Med flagget PÅ kan derfor en `debt`-seksjon med `WARN` (høy gjeld) eller `UNKNOWN` (for lite målt, eller journalen eller revisjonssporet kunne ikke leses) løfte hele Integrasjonssenterets overskrift fra `OK`, selv om de seks første seksjonene er uendret. Det er ønsket (gjeld er et signal eieren skal se), men en organisasjon som ikke fører journalen eller har lite målt vil få en overskrift som ikke var der før. Med flagget AV er overskriften uendret.

### 6.4 Lesing, kobling og skyholdelse

- **Ingen nytt `read*`-symbol** (MC8b retrieval-registerets tak er nådd): de to nye spørringene ligger INNE i `readToolAudit` (en tredje spørring, `GROUP BY tool_id, action, reason LIMIT 5001`, 7 døgn; over 5000 grupper settes ingen telling på noen rad, og seksjonen sier at auth-feil ikke er talt) og `readMaintenance` (en andre spørring gruppert per hendelsestype). Hver ny spørring går i en EGEN tenant-transaksjon etter den gamle lesingen. Med flagget AV kalles begge uten tilleggsvalg og kjører nøyaktig de gamle spørringene.
- **Kobling:** `maintenance` og `debt` bruker samme (gamle) lesing av journalen; feiler den, blir begge ukjent. Feiler en av de NYE spørringene, rammes kun `debt` og de seks første seksjonene er uendret (testet): journalfordelingen gjør hele `debt` ukjent; auth-tellingen gjør auth-feil ukjent og navngir årsaken i sammendraget. De to lesingene av journalen deler ikke øyeblikksbilde (READ COMMITTED): en rad ført mellom dem teller i `debt`, men ikke i `maintenance`, for en connector som allerede har rader; en connectors første rad ført mellom dem er ikke med i noen av dem.
- **Kostnad bak flagget (`NOT VERIFIED` på NAS):** med flagget PÅ kommer to ekstra spørringer (revisjonsspørringen og journalens andre spørring). `LIMIT 5001` begrenser antall GRUPPER i svaret, ikke antall rader databasen må lese og gruppere, og det er ingen `statement_timeout`. En måling i testmiljøet (embedded Postgres, 150 000 syntetiske rader i `audit_events`) ga 591 ms uten og 789 ms med flagget; den er ikke gjentatt her. Indeksdekning for `audit_events(tenant_id, at)` og tiden på NAS er IKKE vurdert: se på begge før flagget slås på i drift.
- **Over 5000 ulike feilårsaker (`DEFERRED`, ingen kodeendring):** da settes ingen telling på NOEN rad, så auth-feil blir ukjent for ALLE connectorer (ikke bare dem som forårsaket overskuddet), og sammendraget sier hvorfor. Låst av testen «5001 grupper: auth-feil er ikke talt for NOEN tilkobling ...» i `apps/api/test/wpi2a-connector-debt-section.test.ts` og av database-testen for organisasjon C i `...-db.test.ts`.
- **Skyholdelse følger den eksisterende regelen** (`GUARDED_CLOUD_WITHHELD_CENTERS` inneholder `integration`): med `JARVIS_RESTRICTED_CONTEXT_GUARD=on` holdes hele senteret, også `debt`, tilbake fra skymodeller og ukjent modell (svaret er `{found:true, withheld:true, ...}` med nøytral tekst). Uten vakten får en skymodell hele senteret slik den allerede gjør i WP-H0 (inkludert `maintenance`-seksjonens vedlikeholdstid per connector, også for finanskoblinger). Seksjonen legger ikke til en ny type innhold, men anbefalingen er å slå flagget på SAMMEN med restricted-context-vakten. Vakten er AV som standard (kun eksakt `on` slår den på), så uten en bevisst aktivering får en skymodell hele senteret inkludert `debt`; det er eksisterende oppførsel, ikke noe `debt` innfører. «Lokal» er dessuten en etikett i modellregisteret inntil `JARVIS_LOCAL_MODEL_URL_GUARD=on` validerer de lokale endepunktene ved oppstart: uten den kan en modell merket «lokal» med en ikke-lokal adresse få senteret også når restricted-context-vakten er PÅ.
- **Tilgang:** uendret. `executive.get_control_center` med `center: "integration"` krever eier med signert enhetsøkt; delegert identitet, annen tenant og passiv stemmeøkt nektes (`control_center_owner_only`, `control_center_requires_signed_device_session`); kill switch stanser kallet.

### 6.5 Slik slår du det på (NAS-verifisering er `NOT VERIFIED`)

1. Anbefalt først: før vedlikeholdshendelser i journalen for connectorene som faktisk har kostet tid, ellers sier seksjonen «målt null».
2. Slå på `JARVIS_RESTRICTED_CONTEXT_GUARD` (se `WPN1_RESTRICTED_HISTORY.md`) hvis skymodeller kan nå kontrollsenteret.
3. Sett `JARVIS_CONNECTOR_DEBT_SECTION=on` i api-miljøet og start api på nytt (flagget leses ved oppstart). Eierpunkter før du gjør det: at overskriftsstatusen kan løftes av `debt` (§6.3), kostnaden og indeksdekningen på NAS (§6.4), og hva en skymodell får se uten restricted-context-vakten (§6.4).
4. Åpne Integrasjonssenteret (eller kall `executive.get_control_center` med `center: "integration"`): siste seksjon heter «Connector-gjeld ...». Kontroller at de seks første seksjonene er uendret, og at ingen punkt viser personnavn eller feiltekst.
5. **Rollback:** fjern flagget (eller sett `off`) og start api på nytt: senteret er da byte-lik WP-H0 igjen. Ingen data er skrevet, så det er ingenting å rydde.

## 7. I2-DOC-sjekklisten (`BLOCKED_EXTERNAL`, bygges IKKE nå)

I2a bygger mekanismen og tabellen, aldri verdien. Alt under krever at eieren åpner for noe I2a ikke har: lesing av leverandørens offisielle dokumentasjon, eller en ekte credential og et sandbox. Dokumentasjon som leses er UBETRODD DATA (aldri instruksjoner); «bekreftet mot dokumentasjonen» krever URL, lesedato og et ordrett sitat på høyst 25 ord, ellers står punktet som `NOT VERIFIED`.

| # | Punkt | Hva eieren må åpne for | Felt som da kan settes (nøyaktig) | Effekt |
|---|---|---|---|---|
| 1 | Scopes mot dokumentasjon: GitHub (Workflows-tillatelsen), Cloudflare (list members, list roles, dashbord-navn for kontoeide tokens), Stripe (tillatelsesnavn for balanse og payment intents, og for refusjon) | at en økt får lese leverandørens offisielle dokumentasjonssider | `d41_audit.unverified_scopes` (fjern bekreftede punkter), så `d41_audit.scopes_verified_against_docs: true` (kun når listen er tom), `d41_audit.verified_on` (dato) og `d41_audit.docs_reference[]`; validatoren krever dato og referanse (`validate.ts`) | `R.docs_checked`: `gap` til `declared` |
| 2 | Cloudflare purge-maksimum (30 eller 100 per kall) | samme | `limits.quotas`, `gaps[]`-raden «cache purge: leverandørens maksimum per kall», og transportens konstant (transportendring, ikke I2) | fjerner `PARTIAL` |
| 3 | Cloudflare 90-dagers rotasjon (Jarvis' egen anbefaling, ikke et leverandørkrav) | samme | `auth.rotation.interval_days` og `auth.rotation.note` | ærlig leverandørfakta |
| 4 | `provider_offers` for connectorer uten repo-evidens (I2b-manifester) | dokumentasjon per leverandør | `d41_audit.read/write/delete/access_control.provider_offers` til `yes`/`no` | låser opp `FULL`-klassifisering (`d41_full_with_unassessed_capability`) |
| 5 | `R.live_read_smoke` og `A.live_reversible_action_smoke` | eierens credential, et sandbox/testmål (blast radius: kun sandbox) og en observert kjøring på NAS | `tests.live_smoke` med status `present` og en sti til smoke-testen (vakten krever at filen nevner connectoren og en handling) | `not_proven` til `declared`; `VERIFIED` først etter en observert kjøring |
| 6 | Strengeste modus i drift | at eieren slår på `JARVIS_TOOL_REQUEST_DIGEST=enforce` og `JARVIS_CLASS_C_PIPELINE=enforce` etter NAS-verifisering | ingen manifestfelt | gjør `strictest`-kolonnen i §4 til det drift faktisk kjører |

`R.health_retry_breaker_runbook` og `A.all_level_r` står som `gap` uansett I2-DOC: circuit breaker er `partial` i alle tre fulle manifester, og lukkes med kjøretidsarbeid, ikke med dokumentasjon.

## 8. `NOT VERIFIED`, `DEFERRED` og `PARTIAL` (aldri stille utelatt)

`NOT VERIFIED`:
- Hele leverandørmodellen i begge verdener (ruter, felt, statuskoder, feilformer, `Retry-After`-form) er «slik koden forutsetter». Ingenting er lest mot leverandørens dokumentasjon eller kjørt mot en ekte konto i I2a.
- GitHub: 422-formen for «Reference already exists», duplikat-PR som 422 med `errors[].message` (transportens egen kommentar kaller den ANTATT), 405 for «ikke mergeable»/«allerede merget».
- Cloudflare: audit-logg v2 krever `since` og `before` (transportens påstand, ikke gjenverifisert); feilkonvoluttens koder; at `Retry-After` er hele sekunder.
- Gjeldsseksjonen på NAS (§6.5): ikke kjørt utenfor testene. Kostnaden bak flagget (§6.4): indeksdekning for `audit_events(tenant_id, at)` og tid på NAS er ikke vurdert, og målingen i testmiljøet (591 til 789 ms med 150 000 syntetiske rader) er ikke gjentatt.

`DEFERRED`:
- Stripe, Google Drive og Vercel gjennom broen (§4.3, §4.4).
- ConnectionGate, organisasjonsvaktene og organisasjons-credentials i broen (§2.5).
- Fulle manifester og tabellen over alle 58 (I2b); delt verktøyliste (I2c, §10).
- Rettelser i gateway og transporter for funnene i §4 (egne WP-er; I2a rører ikke `gateway.ts` eller `live-transports.ts`).
- Runbook-innhold i vakten (vakten leser ikke runbooken, `guard.ts`).
- Vaktens evidensregler og importskanneren er nett mot uhell, ikke bevis mot en villet omgåelse (§5, ærlige grenser). Dekningen utvides bare sammen med nye selvtester.
- Gjeld: en tom, manuelt ført journal gir «lav gjeld» på det som er målt (§6.2); over 5000 ulike feilårsaker gjør auth-feil ukjent for ALLE connectorer (§6.4); ingen `statement_timeout` på de to ekstra spørringene (§6.4). Dagens oppførsel er låst av eksisterende tester; ingen kodeendring.
- Avstemming av en `failed`-rad i verktøyjournalen (§4.1): hører til gateway-pakken.
- Speilrisikoen mellom `productionConnectorDefinitions()` og `productionConnectorDefinitionsWith` (to familielister som en test holder like, §2.2).
- Alt i §7.

`PARTIAL`:
- Cloudflare-verdenen mangler e-postmaskering; workflow-handlingene i GitHub-verdenen har ingen tilstand (§3.3).
- Gjeld: journalen føres manuelt, auth-vinduet er 7 døgn mens journalen er 30, tersklene er grove (§6.2).
- `proven` gjelder to connectorer og to moduser, og ingen av dem har dom bedre enn `gaps` (§4).
- Avvik fra produksjon (§2.3): de skalerte feltene beregnes av broen, men verdenens og oppskriftens avvik er selvrapportert; GitHub- og Cloudflare-`proven` dekker ikke step-up (alle identiteter kjører `signed`).

## 9. Verifisering og rollback

| Hva | Kommando eller handling |
|---|---|
| SDK-vakt og kontraktkit | `node --experimental-transform-types modules/connector-sdk/scripts/report.ts guard` (forventet: `CI-vakt: OK (0 brudd)`, 21 regler, `skeleton-baseline` 48) og `... contract github` / `cloudflare` / `stripe` (CLI-en bruker fakeen: `fake_from_manifest`) |
| Bro og begge verdener | `pnpm exec vitest run modules/connector-sdk/test/real-transport` (embedded Postgres) |
| SDK, vakt og drift | `pnpm exec vitest run modules/connector-sdk ops/connector apps/api/test/wpi-connector-sdk-drift.test.ts modules/core/test/d396-fake-export-guard.test.ts` |
| Gjeldsseksjonen | `pnpm exec vitest run apps/api/test/wpi2a-connector-debt-section.test.ts apps/api/test/wpi2a-connector-debt-section-db.test.ts apps/api/test/wph0-dependencies-down.test.ts` (den andre krever embedded Postgres) |
| Flagg og compose | `node ops/security/generate-compose-env.mjs --write` gir ingen diff i `infra/local/docker-compose.yml`; `pnpm check:containment` |
| Rollback, bro | ingenting å slå av (ingen kjøretidseffekt): slett `test/real-transport/`, verdenene og `real-transport.ts` |
| Rollback, vakt | revert vaktcommiten; baselinen og den frosne kopien står uendret |
| Rollback, gjeld | fjern `JARVIS_CONNECTOR_DEBT_SECTION` og start api (§6.5 punkt 5) |

## 10. Deler som hører til I2b og I2c (legges til her)

- **I2b:** tabellen «id -> full / skeleton (mangler D-64-rad / mangler D-41-leverandørfakta / begge)» for alle 58 registeroppføringer, nye fulle manifester (bølge 1) og registrering av `comms.*` og vekstplattformene. `NOT_BUILT` i I2a.
- **I2c:** én delt verktøyliste mellom `main.ts`/`worker-main.ts` og SDK-et (lukker `production-definitions.ts`-speilrisikoen i `WPI_CONNECTOR_SDK.md` §11). Krever egen hotspot-tildeling. `NOT_BUILT` i I2a.
