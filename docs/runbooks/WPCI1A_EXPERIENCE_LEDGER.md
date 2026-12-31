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
| `tool_executions` (180 d) | verktøy, handling, status, tidspunkt, avklart av eier, aktør, jobb og spor | før-/ettertilstand, parametre, ekstern id, begrunnelser, avklaringstekst | `SUCCESS` kun: avklart av eier, håndhevet etterbetingelse (klasse D) eller ren lesing (klasse A). `failed` → `FAILED`. Alt annet `UNKNOWN` |
| `tasks` (avsluttede) | status, forsøk, avbrytelse, kontraktens lukkede felt | mål, tekst, resultat | `completed` → `UNKNOWN` (selvrapportert), `failed` → `FAILED`, avbrutt → `UNKNOWN` |
| `situation_signal_log` (30 d) | signalkilde, stadium, prioritet, varslet, utfall | signaltekst og grunner | `UNKNOWN` (en vurdering uten handling beviser ingenting) |
| `events` (`CorrectionReceived`) | scoped refs og lukkede felt | korreksjonsteksten; ubetrodde hendelser ignoreres | (korreksjon, ikke erfaring) |

Oppgavefamilien klassifiseres med kontraktens `classifyTaskFamily` (f.eks. `tool.read`, `agent.readonly`, `situation.omission`). Verdier som mangler gis `facts_missing`, aldri en gjetning; ukjent familie
blokkerer læring (`learning_eligible=false`).

**Utelatt helt:** helse- og gjesterom, `SECRET_RESTRICTED` og begrensede domener (lagres aldri, heller ikke med merkelapp); ukjent minneområde (kun merke `space_unknown`); rader fra før en fullført sletting.

**PARTIAL (dokumentert):** verktøykall uten jobb har ukjent område og fanges ikke (et `memory_space`-felt på ledgeren ville lukket hullet, forslag).

## 3. Idempotens og etterpåklokskap

Deterministiske id-er av (tenant, kilde, nøkkel) og merker gir nøyaktig én erfaring selv etter retry eller krasj midt i en runde. Utfallet følger kilden: `UNKNOWN` kan bli verifisert, og et verifisert utfall
endres kun av et strengt NYERE skriv i kilden (ny utførelse under samme nøkkel, eller eierens avklaring), aldri av en eldre eller samme observasjon. Unnlatelser bygger KUN på det som var kjent på
avgjørelsestidspunktet (feltene kopieres fra erfaringen fra da); det senere står i egne `later_*`-felt, og databasen håndhever at beviset er nyere. Glemte, utelatte og undertrykte signaler teller aldri som senere bevis.
Prosjektoren og «glem dette» deler en lås per tenant, så en runde som pågår kan ikke skrive en glemt erfaring tilbake.

## 4. Kjøring

- Flagg `JARVIS_CI_EXPERIENCE`: KUN eksakt `true` slår på; usatt, tom, `off`, `false`, `0`, `no`, `disabled` er av; alt annet nekter oppstart (api og CLI). Settes aldri av en profil.
- Med flagget PÅ kjører api-prosessen to jobber: `experience-ledger-projector` (hvert 5. min., første ved oppstart, hoppes over under nødbremsen eller når bremsen ikke kan leses) og
  `experience-ledger-retention` (hver 6. time, også under bremsen, kun sletting). Kun eierens tenant behandles.
- Flagg AV er identisk med oppførselen uten pakken: ingen databasekall, ingen timer, ingen rute, ingen loggline.

## 5. Eierens innsyn og sletting

- API (kun eier; skjermflate `DEFERRED`):
  - `POST /owner/experience-ledger` med `action` = `list` | `get` | `stats` (filtre: `memory_space`, `task_family`, `outcome`, `limit`, `before`; `experience_id` for `get`).
  - `POST /owner/experience-ledger/forget` med `experience_id` og `confirm: true`; krever signert enhet (step-up). Sletter erfaringen, unnlatelsen og korreksjonen og SPERRER kilden mot ny fangst.
- Terminal: `ops/nas/experience-ledger.sh <status|list|show|forget> --tenant <id> [...]`. `forget` er en dry-run uten `--confirm <tenant>`. Med flagget AV viser kun `status` (flagget); alt annet nektes.
- Sletting av minneområde, person og tenant (`ErasureService`) fjerner erfaringene; merkene (kun digest) beholdes ved person- og områdesletting og slettes med tenanten. Sletting av en samtale fjerner ikke
  erfaringer. En korreksjon som peker på det glemte, fanges aldri, heller ikke når den skrives etter glemmingen.

## 6. Slå på (eierbeslutning, ikke utført)

1. Bekreft oppbevaringsvinduet for `tasks`/`events` (i dag 180 d, midlertidig) og at `G04` kan vurderes.
2. Migrasjon 255 kjøres av den vanlige migrate-tjenesten ved neste utrulling (additiv, ingen endring i eksisterende tabeller).
3. Sett `JARVIS_CI_EXPERIENCE=true` i NAS-`.env`, rull ut på nytt, sjekk loggen for `ci_experience_ledger` (oppstartslinjen) og kjør `ops/nas/experience-ledger.sh status --tenant <id>` (`flag: on`, tellere).
4. Stikkprøve: `list` viser kun referanser og lukkede felt; ingen rå tekst.

**Tilbakerulling:** fjern flagget og rull ut på nytt (ingen data endres; eksisterende rader blir liggende til `retain_until`, men oppryddingen kjører ikke med flagget AV). Skal data fjernes: `forget` før
flagget fjernes, eller en slettetransaksjon. Migrasjonen rulles ikke tilbake (append-only); en eventuell fjerning skjer i en ny migrasjon.

## 7. Kjente begrensninger og åpne beslutninger

| Punkt | Status |
|---|---|
| Skjermflate for innsyn/glemming | `DEFERRED` (API og terminal finnes) |
| Verifiserte utfall fra `ev.outcome-ledger` (EV-11) | `DEFERRED` (WP-CI1b) |
| Produsenter for CRM-, samtale-, forpliktelses- og påminnelseshendelser; `CorrectionReceived` har ingen produsent ennå | `DEFERRED` / `PARTIAL` |
| Verktøykall uten jobb (ukjent område) | `PARTIAL` |
| Oppbevaring etter at flagget slås AV; sletting av egne rader når flagget er AV | EIERBESLUTNING |
| Oppbevaringsvindu for `tasks`/`events` (180 d) | EIERBESLUTNING |
| Fler-tenant (kun eierens tenant behandles) | `DEFERRED` |
| Ingen indeks på `tool_executions(executed_at)` for prosjektorens spørring | kjent begrensning (måles på NAS) |
| Programindeksen melder `dependency_on_planned` (`mc.org-authority` er planlagt, men fasevakten krever den for CI-1) | ÅPEN: ett funn i rapportmodus; må avklares før programindeksen kan settes til `enforce` |
| NAS-kjøring av migrasjon, jobber og sletting | `NOT VERIFIED` |
