# WP-WIRE1b: minnegrafen skrives og avvikene får kilder (runbook)

**Status: BYGGET OG TESTET HERMETISK MOT EKTE (EMBEDDED) POSTGRES MED DE EKTE TJENESTENE OG EKTE `main.ts`. IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.** Ingen ekte leverandør eller modell er kalt (modellen og Telegram er fakes i testene).

Alt nytt er AV som standard. Kun den eksakte verdien `on` slår på; uten flaggene oppfører api, worker og sveipet seg som før.

## Hva som er koblet

| Funn | Før | Etter | Bevis |
|---|---|---|---|
| 2. Minnegrafen | søket utvidet ett hopp via `memory_links` og `relations`, men ingenting skrev dem | skrives i minnets egen transaksjon bak `JARVIS_MEMORY_LINKS` | `modules/memory/test/wpwire1b-memory-links.test.ts`, `apps/api/test/wpwire1b-memory-links-flow.test.ts`, `modules/erasure/test/wpwire1b-graph-erasure.test.ts` |
| 4. Avviksdetektorene | rene funksjoner uten kilde | mates fra `cost_events` og `scheduler_state` i det daglige situasjonssveipet bak `JARVIS_SITUATION_ANOMALY` | `modules/situations/test/wpwire1b-anomaly.test.ts`, `apps/api/test/wpwire1b-situation-flow.test.ts` |
| tillegg: eierens egen tenant | sveipet gikk kun over business-tenants, så eierens person-tenant (dit hendelsesprodusentene skriver) fikk aldri varsler fra det | eierens tenant tas med bak `JARVIS_SITUATION_OWNER_TENANT` | `modules/situations/test/wpwire1b-sweep-owner-tenant.test.ts`, samme flyttest |

## Flagg

| Variabel | Standard | Tjeneste | PÅ | AV |
|---|---|---|---|---|
| `JARVIS_MEMORY_LINKS` | AV | api, worker | minnegrafen skrives | ingen rader, ingen ekstra spørringer |
| `JARVIS_SITUATION_OWNER_TENANT` | AV | api | eierens tenant er med i det daglige sveipet | sveipet går kun over business-tenants |
| `JARVIS_SITUATION_ANOMALY` | AV | api | kostnadshopp og stilnede jobber for eierens tenant | detektorene kjører aldri |

Profilen `infra/local/profiles/full.env` setter alle tre til `on`.

## Minnegrafen

Deterministisk, uten modellkall, i samme transaksjon som skrivingen (`modules/memory/src/memory-links.ts`):

- `related`: aktive minner fra **samme ytring** (samme tenant, område, eier og bevis-episode), maks 5 nye lenker per skrevet minne, ett ordnet par;
- `contradicts`: et forslag i karantene mot den levende raden det strider mot (begge id-ene kommer fra samme skriving). Søket viser kun aktive minner, så lenken utvider ingenting før eieren har godkjent forslaget;
- `co_mentioned` (`relations`): et aktivt minne som nevner minst to entiteter, maks 3 ordnede par; id-en er en hash av tenant, område, fra, til, art og kilde (samme bevis gir aldri to rader).

**Får ingen `related` eller `co_mentioned`:** minner i karantene, ubetrodd innhold (innlimt tekst, e-post, web, verktøy), lav konfidens, en annen persons minner, et annet område, en annen tenant. Ubetrodd innhold som strider mot eierens faktum gir likevel `contradicts` (forslaget står i karantene, og lenken virker ikke før eieren godkjenner det).

**Søket** (`MemoryRetriever.search`) utvider ett hopp fra topptreffene, kun til aktive minner i rommene søket har lov til; utvidede treff merkes `via: link`/`relation`. `co_mentioned` gjør altså at et treff kan hente med seg et annet aktivt minne om samme entiteter i samme tenant og område. Søket filtrerer heller ikke på person (uendret).

**Sletting:** person- og romsletting fjerner radene (lenker via personens minner, relasjoner via personens kilder). «Glem» (ugyldiggjøring) lar lenkene stå, akkurat som entitetskoblingene; søket viser likevel kun aktive minner. En `co_mentioned`-relasjon fra et glemt minne kan fortsatt knytte de to entitetene sammen (andre aktive minner om dem kan hentes med), til person- eller romsletting. Beskyttede minner hentes heller ikke via en lenke på kanaler uten step-up (samme filter som for direkte treff).

**Ikke laget (`DEFERRED`):** `similar` (krever en ekte embedding-modell og en spørring som returnerer id-er), lenker ved godkjenning av et karantenert forslag, etterfylling av eksisterende minner, modellutledede relasjoner.

## Eierens tenant i sveipet

Med `JARVIS_SITUATION_OWNER_TENANT=on` får eierens tenant i rommet `business` samme daglige behandling som business-tenantene (jobben `situation-sweep`, time `JARVIS_SITUATION_SWEEP_HOUR`, standard 7): åpne løkker og hendelser (incidents) vurderes av samme motor, og alle ventende varsler leveres med eierens identitet. Domenepause og stille timer gjelder.

**Kun informasjon:** sveipet utfører aldri auto-ACT for den tenanten det legger til, heller ikke om det finnes en autonomi-binding. (Er tenanten allerede en business-tenant, er ingenting endret.)

**Første kjøring** etter at flagget slås på kan gi flere meldinger (alle åpne hendelser og ventende varsler), høyst 15 per kjøring; resten kommer ved neste.

Andre rom (`home`, `health`) for eierens tenant betjenes som før av hendelsesløperen (`JARVIS_SITUATION_SIGNALS`, se `WPG4_SITUATION_BRIDGES.md`).

## Avvik

Kun med `JARVIS_SITUATION_ANOMALY=on`, i den samme daglige jobben, kun for eierens tenant, som `INFORM` (ingen konfidens, aldri forslag eller handling), uten beløp i teksten. Er eiertenant-flagget av, får tenanten kun avvikssteget: ingen åpne løkker, ingen hendelser, ingen resolve, og bare varsler for avvik sendes.

| Avvik | Kilde | Regel | Nøkkel / domene |
|---|---|---|---|
| Kostnadshopp | `cost_events` for eierens tenant, kun `NOK`, sum per UTC-døgn, siste 31 døgn | siste fullførte døgn mot median/MAD over inntil 28 døgn (minst 14 døgn historikk); robust z ≥ 3,5 **og** minst 2 ganger vanlig dag **og** minst 50 kr mer | `spend_anomaly:ai_cost:<dag>` / `spend` |
| Stilnet jobb | `scheduler_state` for jobbnavnene **denne api-prosessen registrerer** | forventet hvert døgn; stilnet når det har gått mer enn 48 timer siden siste fullføring | `job_stale:<jobb>@<tidspunkt>` / `operations` |

To regler i tillegg til detektorenes:

- en jobb regnes kun som stilnet når den selv ble forsøkt i går eller i forgårs uten å fullføre (en claim uten `completed_at`). Var prosessen nede, eller jobben slått av og nylig på igjen, finnes ingen slike forsøk, og ingen alarm reises;
- en episode som er varslet eller løst av eieren mates aldri inn igjen (ellers ville sveipet åpnet og varslet den på nytt hver dag). En episode som stille timer holdt tilbake, mates inn på nytt.

Avvik løses **aldri automatisk**; eieren lukker situasjonen. En jobb som aldri har fullført gir aldri varsel. Siste dags kostnad vurderes først dagen etter.

**Ikke laget (`DEFERRED`):** worker-jobber (bare api-prosessen kjenner sine jobber), organisasjonstenants, egne kadenser per jobb (alt regnes som daglig), automatisk lukking, kostnader i annen valuta, første kostnad etter en lang rolig periode.

## Tilbakerulling

Sett flagget tilbake til tom verdi og start tjenesten på nytt (api; worker også for `JARVIS_MEMORY_LINKS`). Ingen migrasjon og ingen datasletting. Rader i `memory_links` og `relations` blir liggende og brukes av søket som før; slettes kun på eierens ordre (person-/romsletting). Varslede situasjoner blir liggende som vanlige situasjoner.

## IKKE VERIFIED

- Ikke kjørt på NAS-en eller mot produksjonsdatabasen.
- Ikke kjørt med en ekte modell: uttrekkets navngivning av entiteter avgjør hvor mange relasjoner som oppstår.
- Terskler og hyppighet for avvik er ikke prøvd mot ekte kostnader og jobber.
