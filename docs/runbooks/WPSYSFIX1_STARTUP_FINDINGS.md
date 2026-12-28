# WP-SYSFIX1: produktfeil funnet av full-oppstartsflytene

**Status: `WIRED`.** Ingen nye flagg og ingen migrasjoner. Testet med enhets-, database- og systemflyter i sandkassen. **`NOT VERIFIED`** på NAS og mot ekte leverandører.

## Endret

| Område | Før | Nå |
|---|---|---|
| Hurtigbanens bakgrunnsjobb (`modules/core/src/services/fast-router.ts`) | også spørsmål og listeforespørsler med «i bakgrunnen» kunne bli jobb | kun en tydelig bestilling (bydeform, «bakgrunnsjobb: …» eller «kan du …»), også i setning to og på nynorsk. Spørsmål (uten høflighetsform: alt som slutter med «?»), «fortell meg …», «gi meg en liste/oversikt» og setninger om det som alt kjører blir aldri jobb; ved tvil ingen jobb. Aldri jobb der forrige regel ikke ga det |
| Rategrensene (`apps/api/src/http-guard.ts`, `personal-dav.ts`) | veggklokken; en klokke som gikk bakover kunne gi vedvarende 429 | monoton klokke |
| Inntakene for hendelsesbevis og GitHub-hendelser | nektet legitimasjonsbinding ga 502 | 403 `tool_denied` med samme grunnkode som ellers; ekte leverandørfeil er fortsatt 502 |
| AI-grensens nei | ren tekst på stderr; reservelinjen sa `not_configured` | strukturert JSON-linje uten innhold; `kind: egress_denied` med riktig årsak |
| Workerens hjerteslag | feillinje ved hver oppstart | ingen feil i oppstartsvinduet; uteblitt hjerteslag varsler fortsatt (etter `max(3 × intervallet, 2 min)`) og ping holdes tilbake som før |
| `/infra/status` | `connector_health` til alle innloggede | kun eieren; nytt felt `connector_health_readable` |
| `/health` og `/ready` | driverens feiltekst etter redaksjon | kun `unavailable:<errno/SQLSTATE>`, `unavailable:timeout` eller `unavailable:error` |
| api-loggen ved databaseutfall | sondens feil sto ingen steder | én linje ved tilstandsskifte (`readiness_check_failed` / `readiness_check_recovered`, høyst én pr 30 s), hemmelighetsskannet og uten adresser, porter og navn |
| Standard-seed (`apps/api/src/seed.ts`) | kun `personal`; `/incidents/*` svarte 403 til raden ble lagt inn for hånd | også eierens `business` (idempotent; en rad som finnes fra før endres ikke) |
| Selvdiagnosen | «stoppet av eieren» også når vakthunden slo på bryteren | sier hvem (vakthunden ved kostnadsgrensen, ellers eieren; ingen påstand uten tekst) |
| Situasjonssveipet | en bedriftstenant eieren ikke er suveren i ga «mislykket sveip» og nye forsøk | varslene blir stående i køen, sveipet er sunt og logger `situation_sweep_skipped`; alt annet er fortsatt en feil |
| `finance-budget-cli show` | varslet bare når ingen valuta hadde dagsgrense | varsler pr valuta |
| Revisjonsraden for et refusjonsavslag fra utbetalingsgrensen | uten sesjons-id | sesjon og enhet fra den betrodde identiteten |

## Endret atferd eieren bør vite om

- «list … i bakgrunnen», «vis … i bakgrunnen» og «… i bakgrunnen?» (uten «kan du» eller «er du snill») bestiller ikke lenger en jobb. Si «hent … i bakgrunnen» eller «bakgrunnsjobb: …».
- Står `readiness_check_failed` i api-loggen, sier `state` feilkoden og `detail` den maskerte feilteksten.
- Får du ikke situasjonsvarsler for en bedriftstenant: se etter `situation_sweep_skipped` i api-loggen. Eierens Telegram gjelder kun suverene tenants (`JARVIS_OWNER_EXTRA_TENANTS`, tom som standard).

## Eier-handlinger (NAS)

Ingen nye variabler. Oppdater på vanlig måte. `migrate`-tjenesten kjører seeden, som legger til virksomhetsrommet. Kontroll (kun lesing):
`SELECT space FROM memory_spaces WHERE tenant_id = '<eierens tenant>' ORDER BY space;` skal vise minst `business` og `personal`.

## Ikke verifisert

- Ekte NAS-oppstart, ekte Docker-helsesjekker og ekte leverandører (kun falske i testene). Api-helsesjekken i compose bruker kun HTTP-status, ikke teksten.

## Tilbakerulling

Tilbakefør commitene (`git revert`). Ingen skjemaendringer. Seed-raden er ufarlig å beholde.
