# WP-CI1a: erfaringsregisteret (HF6 CI-1)

**Status:** `DORMANT` (av bak `JARVIS_CI_EXPERIENCE`), `NOT VERIFIED` på NAS. Ingen atferd: registeret leses aldri av ruting, policy, minne eller modell, og det utfører ingenting. Gaten `G04` og akseptanseradene er
fortsatt `OPEN` til evidens er registrert (kartet `config/learning/acceptance-map.json`).

## 1. Hva det er

Et passivt register over hva som skjedde, slik at et senere læringssteg har et sporbart grunnlag. Kun referanser og lukkede felt lagres, aldri rå nyttelast.

| Tabell (migrasjon 255) | Innhold |
|---|---|
| `ci_experiences` | én rad per kilderad: oppgavefamilie, utfall med grunnlag, lukkede trekk, referanser, sensitivitet, læringsegnethet og `retain_until` |
| `ci_missed_opportunities` | «lot være, og det viste seg å være feil»: motoren ignorerte/husket, og SAMME situasjon eskalerte innen 7 dager |
| `ci_session_deltas` | korreksjoner i samme økt (kun referanser og koder, aldri korreksjonsteksten) |
| `ci_capture_marks` | prosjektorens merker (kun digest av kildenøkkel, tilstand, tidspunkt): idempotens og «glemt» |

Utfallsevidens har INGEN egen tabell (den eies av `ev.outcome-ledger`, D-547).

## 2. Kilder, oppgavefamilier og utfall

| Kilde | Leses | Leses ALDRI | Utfall |
|---|---|---|---|
| `tool_executions` (180 d, kun klasse B-D har rad) | verktøy, handling, status, tidspunkt, avklart av eier, aktør, jobb og spor | før-/ettertilstand, parametre, ekstern id, begrunnelser, avklaringstekst | `SUCCESS` kun: avklart av eier eller håndhevet etterbetingelse (klasse D). `failed` → `FAILED`. Alt annet `UNKNOWN` |
| `tasks` (avsluttede) | status, avbrytelse, kontraktens lukkede felt; mål, svar og feiltekst kun i minnet, til klassifisering (WP-CI1b §3) | lagres aldri: mål, kontrakt, svar, feiltekst | `completed` → `UNKNOWN` (selvrapportert), `failed` → `FAILED`, avbrutt → `UNKNOWN` |
| `situation_signal_log` (30 d) | signalkilde, stadium, prioritet, varslet, utfall | signaltekst og grunner | `UNKNOWN` (en vurdering uten handling beviser ingenting) |
| `events` (`CorrectionReceived`) | scoped refs og lukkede felt | korreksjonsteksten; ubetrodde hendelser ignoreres | (korreksjon, ikke erfaring) |

Oppgavefamilien klassifiseres med kontraktens `classifyTaskFamily` (f.eks. `tool.write_reversible`, `agent.mutating`, `situation.omission`). Verdier som mangler gis `facts_missing`, aldri en gjetning; ukjent familie
blokkerer læring (`learning_eligible=false`).

**PARTIAL/DEFERRED (rene lesinger):** verktøygatewayen skriver ingen `tool_executions`-rad for klasse A, så familien `tool.read` og utfallet «ren lesing fullført» oppstår aldri i produksjon (regelen finnes i koden, men nås ikke):
registeret inneholder ingen rene lesinger. En egen lesekilde er en senere pakke. `agent.readonly` oppstår i praksis bare for oppgaver sendt manuelt til `/tasks/submit` med profilen `research` eller `verifier` (de interne
produsentene bruker `executive` eller `coding`). I praksis er derfor `situation.omission` den eneste læringsegnede familien som oppstår uten manuelle oppgaver, og bare når situasjonsmotoren er slått på
(`JARVIS_SITUATION_SIGNALS=on`, av som standard). Verktøy i klasse B gir `tool.write_reversible` og klasse C og D `UNKNOWN` (bare når kallet hører til en jobb med kjent minneområde), og interne jobber med minneområde gir
`agent.mutating` (selvmodifiseringsjobbene har ingen og gir bare merket `space_unknown`). Ingen av disse er læringsegnet.

**Utelatt helt:** gjenkjente helseopplysninger (nøkkelordbasert, ikke uttømmende), helse- og gjesterom, økonomi- og helseverktøy (også jobber som har fått tilgang til dem via `allowed_tools`, og kallene under dem), `SECRET_RESTRICTED` og begrensede domener (lagres aldri, heller ikke med merkelapp); jobber systemet selv har merket begrenset, eller der svaret eller feilen har strengt fortrolig innhold som systemet gjenkjenner, og kallene under dem (WP-CI1b §3; kall under en jobb med verktøy registreres først når jobben er avsluttet); ukjent minneområde (kun merke `space_unknown`); rader fra før en fullført sletting. Andre jobber som bare nevner penger (f.eks. budsjett eller faktura) kan være med, kun som referanser uten tekst.

**PARTIAL (dokumentert):** verktøykall uten jobb har ukjent område og fanges ikke, f.eks. PR-publiseringen, som ikke sender `task_id` (et `memory_space`-felt på ledgeren ville lukket hullet, forslag).

## 3. Idempotens og etterpåklokskap

Deterministiske id-er av (tenant, kilde, nøkkel) og merker gir nøyaktig én erfaring selv etter retry eller krasj midt i en runde. Utfallet følger kilden: `UNKNOWN` kan bli verifisert, og et verifisert utfall
endres kun av et strengt NYERE skriv i kilden (ny utførelse under samme nøkkel, eller eierens avklaring), aldri av en eldre eller samme observasjon. Et nyere skriv med samme utfall flytter observasjonstiden (et nytt utfall som kan rettes, WP-CI1b). Unnlatelser bygger KUN på det som var kjent på
avgjørelsestidspunktet (feltene kopieres fra erfaringen fra da); det senere står i egne `later_*`-felt, og databasen håndhever at beviset er nyere. Glemte, utelatte og undertrykte signaler teller aldri som senere bevis.
Prosjektoren og «glem dette» deler en lås per tenant, så en runde som pågår kan ikke skrive en glemt erfaring tilbake.

## 4. Kjøring

- Flagg `JARVIS_CI_EXPERIENCE`: KUN eksakt `true` slår på; usatt, tom, `off`, `false`, `0`, `no`, `disabled` er av; alt annet nekter oppstart av api og CLI-ens `status` (innsyn og sletting virker uansett). Levert konfigurasjon (compose, `service-env.mjs`, `.env.example`) holder det AV (D-515). Kun den hermetiske testprofilen `infra/local/profiles/full.env` (FakeWorld, system-flytene XX-02 til XX-04) slår det på.
- Med flagget PÅ kjører api-prosessen to jobber: `experience-ledger-projector` (hvert 5. min., første ved oppstart, hoppes over under nødbremsen eller når bremsen ikke kan leses) og
  `experience-ledger-retention` (hver 6. time, også under bremsen, kun sletting). Kun eierens tenant behandles.
- Flagg AV er identisk med oppførselen uten pakken: ingen databasekall, ingen timer, ingen rute, ingen loggline.

## 5. Eierens innsyn og sletting

- API (kun eier; skjermflate `DEFERRED`; rutene finnes bare med flagget PÅ):
  - `POST /owner/experience-ledger` med `action` = `list` | `get` | `stats` (filtre: `memory_space`, `task_family`, `outcome`, `limit`, `before`; `experience_id` for `get`).
  - `POST /owner/experience-ledger/forget` med `experience_id` og `confirm: true`; krever signert enhet (step-up). Sletter erfaringen, unnlatelsen og korreksjonene og SPERRER kilden mot ny fangst.
- Terminal: `ops/nas/experience-ledger.sh <status|list|show|forget|purge> --tenant <id> [...]`. `forget` og `purge` er en dry-run uten `--confirm <tenant>`. `purge` sletter utløpte rader (`retain_until` passert) slik
  oppryddingsjobben gjør. Innsyn og sletting (`list`, `show`, `forget`, `purge`) virker uansett flagg (eierhandlinger; ingen ny oppstartsatferd når flagget er AV); `status` viser flagget og tellerne.
- En korreksjon peker på en erfaring (`experience:<id>`) eller på en kilde som digest (`tool_execution:k_…`, `task:k_…`), aldri rå kildenøkkel. «Glem» følger både `prior_ref` og `target_ref`; en korreksjon som peker på det
  glemte, fanges aldri, heller ikke når den skrives etter glemmingen.
- Sletting av minneområde, person og tenant (`ErasureService`) fjerner erfaringene; merkene (kun digest) beholdes ved person- og områdesletting og slettes med tenanten. Personsletting tar også korreksjoner knyttet til
  personens jobber og erfaringer, også når en annen har skrevet dem og uansett hvilket minneområde korreksjonen ligger i. En korreksjon uten jobbkobling som peker på noe registeret ikke har en erfaring for (aldri
  fanget, eller utløpt og ryddet), blir stående som en innholdsløs referanse til dens egen oppbevaringstid er ute. Sletting av en samtale fjerner ikke erfaringer.

## 6. Slå på (eierbeslutning, ikke utført)

1. Bekreft oppbevaringsvinduet for `tasks`/`events` (i dag 180 d, midlertidig) og at `G04` kan vurderes.
2. Migrasjon 255 kjøres av den vanlige migrate-tjenesten ved neste utrulling (additiv, ingen endring i eksisterende tabeller).
3. Sett `JARVIS_CI_EXPERIENCE=true` i NAS-`.env`, rull ut på nytt, sjekk loggen for `ci_experience_ledger` (oppstartslinjen) og kjør `ops/nas/experience-ledger.sh status --tenant <id>` (`flag: on`, tellere).
4. Stikkprøve: `list` viser kun referanser og lukkede felt; ingen rå tekst.

**Tilbakerulling:** fjern flagget og rull ut på nytt (ingen data endres; eksisterende rader blir liggende, og den automatiske oppryddingen kjører IKKE med flagget AV (`DEFERRED`), så de kan bli liggende forbi
`retain_until`). Fjern dem med `ops/nas/experience-ledger.sh purge` (utløpte rader) eller `forget` (enkeltrader); begge virker med flagget AV. Migrasjonen rulles ikke tilbake (append-only); en eventuell fjerning
skjer i en ny migrasjon.

## 7. Kjente begrensninger og åpne beslutninger

| Punkt | Status |
|---|---|
| Skjermflate for innsyn/glemming | levert i WP-CI1b (`WPCI1B_EXPERIENCE_CORRECTIONS.md`), `DORMANT` bak flagg |
| Verifiserte utfall fra `ev.outcome-ledger` (EV-11) | `DEFERRED` (WP-CI1b) |
| Produsenter for CRM-, samtale-, forpliktelses- og påminnelseshendelser; `CorrectionReceived` produseres kun av eierrettelsen (WP-CI1b) | `DEFERRED` / `PARTIAL` |
| Verktøykall uten jobb (ukjent område) | `PARTIAL` |
| Rene lesinger (klasse A, `tool.read`) fanges ikke; `agent.readonly` bare ved manuell innsending | `PARTIAL` / `DEFERRED` |
| Automatisk opprydding mens flagget er AV (terminalens `purge`/`forget` virker) | `DEFERRED` |
| Prosjektoren merker kun datafeil (SQLSTATE 22/23); andre feil prøves igjen hver runde, så 200 varig feilende rader (rundestørrelsen) i en kilde kan sperre nyere rader | kjent grense |
| En jobb med både `business` og `personal` føres på `personal`; sletting av `business`-området tar ikke erfaringen (kun referanser) | kjent grense |
| Unnlatelser: et senere signal med prioritet `high` teller uansett hva den første vurderingen hadde; alvorligheten settes av det første senere signalet | kjent grense |
| `verified_on_success` leses fra dagens verktøyregister, også for rader opptil 180 dager gamle | kjent grense |
| En korreksjon skrevet av en annen om en slettet persons erfaring, men prosjektert etter slettingen, blir stående som en innholdsløs peker; områdesletting tar ikke korreksjoner i andre områder som peker inn i det slettede | kjent grense |
| `retain_until` avgrenses ikke ved INSERT (kun prosjektoren setter den); app-rollen kan sette slettemerket og fjerne «glemt»-merker (samme mønster som resten av repoet) | kjent grense |
| Oppbevaringsvindu for `tasks`/`events` (180 d) | EIERBESLUTNING |
| Fler-tenant (kun eierens tenant behandles) | `DEFERRED` |
| Ingen indeks på `tool_executions(executed_at)` for prosjektorens spørring | kjent begrensning (måles på NAS) |
| Programindeksen melder `dependency_on_planned` (`mc.org-authority` er planlagt, men fasevakten krever den for CI-1) | ÅPEN: ett funn i rapportmodus; må avklares før programindeksen kan settes til `enforce` |
| NAS-kjøring av migrasjon, jobber og sletting | `NOT VERIFIED` |
