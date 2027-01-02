# WP-EV2: utvidede tjenestemål, forverring og datakvalitet (HF2 EV-2)

Utvider SLO-rapporten (`executive.get_slo_report`, samtalen «tjenestemål», selvdiagnosens `slo`/`drift`/`data_quality`) med det
som kan måles ærlig fra data Jarvis allerede lagrer. Ingen ny telemetri, ingen nye tabeller eller verktøy, kun lesing og tall.
**Ukjent er aldri OK.** Alle nye målverdier og terskler er **forslag** til eieren har fastsatt dem.

## Flagg

`JARVIS_EV_SLO_EXTENDED=on` (kun eksakt `on`; usatt, `off`, `true` og alt annet er AV). Leses én gang av api-prosessen, og
ved hver kjøring av utgivelses-CLI-en (`ops/nas/release.sh`, som kjører i `migrate`), med samme komponering, slik at frysen er lik
(se `WPEV8_RELEASE_PLANE.md`; flagget og `JARVIS_WORKER_REGISTRY`/`JARVIS_EV_OUTCOME_LEDGER` må derfor nå begge).
AV er rapporten uendret (låst av en gyllen sammenlikning mot forrige versjon).

| Del | Krever i tillegg | Uten det |
|---|---|---|
| Hjerteslag per rolle | `JARVIS_WORKER_REGISTRY=on` (api og worker) | UKJENT, med årsak |
| Kost per vellykket utfall | `JARVIS_EV_OUTCOME_LEDGER=on` | ikke vurdert, med årsak |
| Foreldede integrasjonsdata | `JARVIS_KNOWLEDGE_SYNC_STATE=on` i worker (skriver tilstanden) | UKJENT når det ingen rader er |
| Eval-score | lukkede kjøringer i eval-laboratoriet | for lite data |

Slå på: legg `JARVIS_EV_SLO_EXTENDED=on` i `.env` (nevnt i `.env.example`; `infra/local/profiles/full.env` har den på) og start api på nytt.
Slå av: fjern linjen (eller `off`) og start api på nytt. Ingen data å rydde.

## Nye tjenestemål (forslag)

| Id | Måler | Mål | Vindu | Minst |
|---|---|---|---|---|
| `worker_availability` | svakeste forventede rolle (api, worker): andel 5-min-bøtter med hjerteslag | 95 % | 24 t | 12 bøtter |
| `integration_success` | **skrivehandlinger** (klasse B-D) per leverandørverktøy med nok kall, svakeste: `succeeded` av `succeeded`+`failed` | 90 % | 168 t | 5 kall |
| `memory_extract_success` | **modellkall** til uttrekk (`cost_events` med formål EXTRACT): andel vellykkede kall | 90 % | 24 t | 10 kall |

Hvilke verktøy som er «integrasjoner»: connector-registeret (`live_test.tool_id`, ellers id-en), infra-målene, annonsesynken
(`googleads`, `metaads`), annonseskrivingene (`growth_*`) og bilen (`car`). Interne verktøy (`tasks`, `memory`, `executive`,
`finance_spend` ...) teller ikke. Heller ikke Jarvis sin egen hovedbok på integrasjonsverktøyene, det vil si handlinger med den
interne credential-referansen i verktøyregisteret (finans-nødbryteren, leverandørregisteret, betalingsutkast og andre rene
tilstandsendringer): de teller verken som suksess eller feil. En test holder listen mot det registrerte verktøyregisteret.
**Ikke målt:** lesekall (klasse A) journalføres ikke, så en leverandør der bare lesingene feiler, synes ikke her
(leverandørhelse kan fange det); sendinger via Jarvis' egne verktøy (`comms`, `telephony`) og skrivinger utenom
verktøy-gatewayen (f.eks. Apple DAV, som bare føres i revisjonsloggen) er heller ikke med. Uttrekksmålet er
DELVIS: et uleselig modellsvar teller som vellykket, et forsøk før fallback teller som feil, og kunnskapens entitetspass bruker
samme formål og er med.

UKJENT (aldri OK) også når: en forventet rolle har under en times måling, uavklarte verktøykall kunne snudd et ellers innfridd
integrasjonsmål, eller et verktøy med for få kall til å vurderes har minst to mislykkede eller uavklarte (kun antallet verktøy
nevnes). Uavklart er alt annet enn `succeeded` og `failed`: `unverified`, reservasjoner eldre enn 5 minutter og de statusene
avstemmingssveipet (`JARVIS_TOOL_LEDGER_RECONCILE`) flytter dem til (`unknown_outcome`, `needs_resolution`). Et brudd vises uansett.
**Grensen:** ett mislykket kall av 1-4 til et verktøy gir fortsatt OK (verktøyet vurderes ikke og markeres ikke), så et enkelt
feilet kall mot et sjelden brukt verktøy synes ikke her.

**Virkninger av et brudd** er de samme som for de andre målene: hendelse med alvorlighet «normal» når
`JARVIS_INCIDENT_PRODUCERS_ENABLED=true` og teller i «change freeze». Et nytt mål alene teller aldri som observerbarhet (det kan
ikke oppheve en frys). V5-forslagene har ingen regel for de nye målene og sier det. Hendelsesbeviset navngir aldri et
finansverktøy (hendelser har ingen eier-port; rapporten for eieren gjør). Hendelsen er nøklet på målet, ikke verktøyet (DELVIS):
slutter et ødelagt verktøy å bli kalt, eller har det høyst ett mislykket eller uavklart kall igjen i vinduet, kan et annet verktøys
OK løse den.

**Selvdiagnosen:** `slo` er OK bare når minst ett av grunnmålene er innfridd (et utvidet mål alene, f.eks. hjerteslaget, sier ikke
at tjenestene virker), og `drift` er UKJENT når alle de fire grunnseriene mangler data. Brudd og funn teller alltid.

## Forverring (funn, ikke brudd)

| Serie | Sammenlikning | Funn når | Krever minst |
|---|---|---|---|
| `eval:score` | siste 7 døgn mot de 28 før, per rom, suite-innhold og modell | snittet faller minst 0,10 | 10 og 20 svar |
| `outcome:cost` | samme vinduer, per rom: AI-kost per vellykket utfall | øker minst 50 % og minst 1 kr | 5 og 10 utfall |
| `user:corrections` | ingen: ingen produsent registrerer korrigeringer ennå | aldri | alltid «for lite data» |

Eval: kun fullførte kjøringer; kjøringer i en åpen blindsammenligning utelates; `needs_human`/`error` holdes utenfor scoren og telles
(`needs_human` også etter at eieren har vurdert svaret: `eval_labels` leses ikke).
En ny modell eller endret suite har ingen basis (starter på nytt). Utfall: kun gjeldende `SUCCESS`-observasjoner, hvert utfall telles;
oppgavens kostnad fordeles likt på oppgavens utfall i de to vinduene (en oppgave med utfall i begge teller ikke kostnaden to
ganger). Utfall uten kostnadsføring holdes utenfor og telles; et avkortet utvalg (over 5000 utfall) vurderes ikke. Grunnlag (suite
og modell, eller minnerom) med data men for få målinger står under «ikke målt» med antallet: at ett grunnlag kunne vurderes gjør
ikke de andre stabile.

## Datakvalitet (kun tall)

- **Korrupte data:** aktive eller karantenerte minner med tomt/blankt emne eller innhold, U+FFFD, kontrolltegn (unntatt tab,
  linjeskift og vognretur; C1-tegn bare i en UTF8-database), `valid_to` før `valid_from`, eller `confidence` utenfor 0-1.
- **Foreldede integrasjonsdata:** kilder i `knowledge_sync_state` med ugyldig markør, vannmerke eldre enn 72 t eller full lesing
  eldre enn 336 t (eller aldri). Ingen rader = UKJENT, aldri 0.
- `health`- og `guest`-minne måles aldri.

## Sikkerhet og personvern

- Kun aggregater: ingen minnetekst, emner, spørsmål, svar, parametre eller person-id-er i rapporten. Tenant-RLS og rom-RLS.
- **Skyvernet gjelder bare med `JARVIS_RESTRICTED_CONTEXT_GUARD=on`** (standard er av; `full.env` har den på). Da får en sky- eller
  ukjent modell aldri AI-kost (verken funn eller «ikke målt»-linjen om kost), finansverktøy (egen visning av integrasjonsmålet uten
  dem) eller suite-navn og modell (eval-funnet gjøres nøytralt), og selvdiagnosen holdes helt tilbake. Eieren og en lokal modell får
  alt. Med vakten av får også skyen hele rapporten (samme mønster som før).
- Samtalesvaret «tjenestemål» lagres som annet verktøysvar (holder senere turer minst PRIVATE; med begrenset-vakten på regnes
  det som begrenset, som i dag).

## Kjente begrensninger (DEFERRED)

- Tale-, mobil-, Watch- og Core-latens har ingen lagret telemetri. Forretningsflyter dekkes bare av `jobs_success`
  (sveipekjøringer lagres ikke). Hallusinasjon måles ikke direkte.
- Brukerkorrigeringer: ingen produsent (WP-DX1b).
- **Kost per vellykket utfall kan ikke vurderes i dag.** Eneste produsent (utfallssveipet) fører hvert utfall med sveipets egen
  `task_id`, som ikke har kostnadsføring; rapporten sier det under «ikke målt». Målet virker først når utfall føres med
  arbeidsoppgavens `task_id` (egen endring i produsenten, DEFERRED).
- Synk-tilstanden skrives bare for kilder worker synker med `JARVIS_KNOWLEDGE_SYNC_STATE=on`; en fjernet kilde beholder radene.
- Terskelen for full lesing (336 t) følger ikke `JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS` (worker, standard 168 t): et lengre intervall
  enn 336 t gir falske «foreldet», og ved et kortere oppdages en uteblitt full lesing først etter 336 t (DELVIS).

## Feilsøking

- «måling feilet» / «kunne ikke leses»: api-loggen har linjen `ev2_slo_read_failed` med del (`series:<serie>`, `integration`, `eval`,
  `outcomes`, `corrupted`, `stale`), feilklasse og kode (aldri feilteksten). For en serie står feilen også i målets detaljtekst. Andre
  deler av rapporten virker. Feiler lesingen av et tjenestemål, regnes det som frys (se `WPEV8_RELEASE_PLANE.md`).
- Hjerteslag alltid UKJENT: sjekk at `JARVIS_WORKER_REGISTRY=on` i **både** api og worker, og at begge har kjørt i over en time.
- Rapporten caches i 30 sekunder.

Kode: `apps/api/src/slo-extended-source.ts` (lesing), `modules/executive/src/slo/extended.ts` (regler),
`modules/executive/src/finance-withheld.ts` (sky-forming). Tester: `apps/api/test/wpev2-*.test.ts`,
`modules/executive/test/ev2-slo-extended.test.ts`.
