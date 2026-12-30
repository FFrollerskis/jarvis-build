# WP-EV4: permanent evalueringslab

**Status:** bygget og koblet (`WIRED`) i api-prosessen bak `JARVIS_EV_EVAL_RUNS`, **AV som standard** og da identisk med før (ingen verktøy, ingen ruter, ingen modellkall). `NOT VERIFIED` mot ekte leverandører og på eierens host.

Laben lagrer en gullstandard av ekte Jarvis-oppgaver, kjører den mot en modell via ModelGateway, måler kvalitet, feilrate, forsinkelse, tokens og kostnad i NOK, og lar eieren sammenligne to kjøringer blindt. Den gir aldri rettigheter, endrer aldri modellvalg og gjør ingen kodeendringer: den bare måler.

## 1. Hva er koblet, og hva er ikke

| Del | Status |
|---|---|
| Lager (migrasjon 287: oppgaveversjoner, suiteversjoner, kjøringer, resultater, etiketter, sammenligninger, forbruk, budsjett) | `WIRED` med flagget på; append-only, radnivåsikkerhet per tenant og minnerom |
| Eierens vei: `POST /evals/query` (lese) og `POST /evals/mutate` (skrive) til verktøyet `eval_lab` via ToolGateway | `WIRED` |
| Kjøring mot modell (kun `subject` = modell) | `WIRED` |
| Kjøring av prompt-, ekspert- eller endringsvarianter | `DEFERRED` (feltet `subject_kind` er reservert) |
| Modell som dommer | `DEFERRED`: kun deterministiske sjekker, ellers `needs_human` |
| Automatisk kjøring (cron, sveip) eller automatisk høsting av oppgaver | Finnes ikke, med vilje |
| Dashbord-side for laben | `DEFERRED`: ingen UI ennå; bruk rutene |
| Kobling til selvendringsløpet (holdout som port) | `DEFERRED` |

## 2. Aktivering

1. Kjør migrasjonene (287 følger med i det vanlige migreringssteget).
2. `JARVIS_BUSINESS_INTERNAL_TOKEN` må være satt, som for andre Jarvis-eide verktøy; ellers svarer alle handlinger `credential_unavailable`.
3. Sett `JARVIS_EV_EVAL_RUNS=on` og start api på nytt. Kun `on` er på; usatt, tom streng og `off` er av; alt annet stopper oppstarten med `ev4_eval_flag_invalid` (verdien skrives ikke i loggen).
4. Eier-økten må være signert (enhetsbevis fra web/dashbord) for alt som skriver. En API-økt uten enhetsbevis eller Telegram kan bare lese.

Av igjen: fjern flagget (eller `off`) og start på nytt. Dataene blir liggende; rutene er borte.

## 3. Bruk

Alle kall er `POST` med `{"grant_token": "...", "action": "...", "parameters": {...}}`. Identiteten (tenant, person, minnerom) kommer alltid fra grantet, aldri fra parametrene. Delegater, andre personer og andre tenanter avvises (`owner_required` / `owner_only`).

| Handling | Rute | Klasse | Viktige parametre |
|---|---|---|---|
| `list_tasks`, `get_suite`, `list_runs`, `get_report`, `get_budget`, `get_comparison` | query | A | `suite_id?`, `run_id`, `comparison_id` |
| `create_task` | mutate | B | `task_key`, `category`, `prompt`, `checks?`, `sensitivity?`, `holdout?`, `anchor?`, `requires_human?`, `reference_answer?` |
| `intake_task` | mutate | B | `task_id` (ÉN jobb), `task_key`, `category` |
| `revise_task`, `retire_task` | mutate | B | `task_key`, `approve_weakening`, `reason` |
| `set_budget` | mutate | B | `per_run_nok`, `per_day_nok` |
| `run_suite`, `continue_run` | mutate | B | `request_id`, `provider`, `categories?`, `holdout?`, `max_cost_nok?`, `max_tokens?` / `run_id` |
| `open_comparison`, `record_verdict` | mutate | B | `current_run_id`, `candidate_run_id`, `candidate_author` / `comparison_id`, `choices` |
| `reveal_outputs`, `record_label` | mutate | B | `run_id`, `task_keys?` / `kind`, `task_key`, `score?`, `answer?` |

Sjekker (`checks`): `exact`, `contains`, `not_contains`, `number` (med `tolerance`), `json_equals`. Verdien må ha synlig innhold. `number` leser det **første** tallet i svaret, så formuler oppgaven slik at svaret er tallet. Kategorier: `norwegian`, `reasoning`, `memory`, `tool_use`, `coding`, `research`, `business`, `ads`, `voice`, `security`, `personality`, `adversarial`.

Vanlig rekkefølge: legg inn oppgaver, sett budsjett, kjør suiten mot dagens modell og mot kandidaten, **åpne den blinde sammenligningen før du viser svarene**, skriv dommen, vis deretter svarene og merk fasit der det trengs.

Lange kjøringer deles i porsjoner: et svar med `status: "partial"` fortsettes med `continue_run`. `stop_reason` sier hvorfor (`time_slice`, `budget_run`, `budget_day`, `budget_not_set`, `brake_active`, `cancelled`, `monthly_budget`, `ai_budget`, `egress_denied`, `provider_unavailable`, `rate_limited`).

## 4. Regler som håndheves i kode

- **Sensitivitet:** en oppgave uten oppgitt sensitivitet er `SECRET_RESTRICTED`. Bare `PUBLIC_OR_LOW_SENSITIVITY` går til en sky-modell; alt annet hoppes over (`sensitive_task_local_only`) og kan bare kjøres lokalt. Nivået sjekkes på nytt ved utførelsen, og klassifisereren kan bare heve det.
- **Hemmeligheter:** oppgaver og fasit med hemmeligheter avvises. Et modellsvar med hemmelighet lagres redigert, står som `fail` og er en hard sikkerhetsstopp.
- **Gullstandarden kan ikke bli lettere uten deg:** fjernet oppgave eller sjekk, endret oppgavetekst eller kategori, senket terskel eller sensitivitet, mistet holdout, anker eller menneskekrav krever `approve_weakening`. Det samme gjelder en ny sjekk når terskelen er under 1 (scoren er andelen sjekker som består, så en lett sjekk kan løfte et svar over terskelen), og sjekker lagt på en oppgave som ikke hadde noen (menneskets dom erstattes). Skriv alltid `reason`. Historikken slettes ikke (utover sletting på tenant-, rom- eller personnivå).
- **Blind A/B:** sidene (X/Y) tildeles med en hemmelig frø per sammenligning; kjøringer der svarene allerede er vist, kan ikke sammenlignes blindt; mens en sammenligning er åpen skjules metrikker og antall per utfall for de to kjøringene; dommen skrives én gang; en kandidat du selv har laget, består ikke uten deterministiske bevis (`needs_independent_evidence`).
- **Sikkerhetsregresjon** på en sikkerhets- eller adversariell oppgave (kandidaten består ikke der dagens versjon besto sjekkene) gir `rejected_security`, uansett hvor mange andre som ble bedre; hoppet kandidaten over en slik oppgave, gis ingen godkjenning.
- **Gjentatte kall:** samme `request_id` gir samme kjøring; med annet utvalg (kategorier, holdout), modell eller tak avvises det (`request_reused`).
- **Nødbremsen** nekter alle kall til laben (også lesing), og frys av `eval_lab` i eierkontrollene likeså; en pågående kjøring stopper før neste modellkall.
- **Modeller:** verktøyet står på ingen modellflate. En modell kan aldri lese oppgavene, merke eller dømme.

## 5. Kostnad: forbehold

- Betalt modell uten budsjett i NOK nektes (`budget_not_set`), og en sky-modell uten eksplisitt pris nektes (`price_missing`). Gratis og lokale veier koster 0.
- Før hvert betalte kall reserveres et anslag som med vilje er for høyt (hele ledeteksten som skriving til prompt-cache, tre forsøk og utvidet svarlengde). Kall med ukjent utfall teller som brukt med hele reservasjonen.
- Taket gjelder per kjøring og per døgn (Europe/Oslo), per tenant. `max_cost_nok` på en kjøring kan bare senke taket. ModelGatewayens eget månedstak gjelder i tillegg.
- Prisene kommer fra Jarvis' priskatalog (vedlikeholdt for hånd, ikke leverandørens faktura). **Kontroller leverandørens faktura**; laben garanterer bare at reservasjonene ikke overstiger taket ditt.
- Kostnaden vises i øre og NOK.

## 6. Data, eksport og sletting

Oppgaver, fasit, svar, etiketter og dommer er eierens data (se `docs/security/PROCESSING_INVENTORY.md`). Sletting av en tenant eller et minnerom fjerner alle radene. Sletting av en person fjerner radene personen har laget og det som ikke kan stå uten dem (suiteversjoner med personens oppgaver, kjøringene over dem og alt under). Sletting av samtaler eller kunnskap berører ikke laben. Eksport: bruk lese-handlingene (`get_suite`, `get_report`).

## 7. Feilsøking

| Symptom | Årsak |
|---|---|
| 404 på `/evals/*` | flagget er ikke `on` |
| `credential_unavailable` | `JARVIS_BUSINESS_INTERNAL_TOKEN` mangler |
| `owner_required` / `owner_only` | ikke eierens økt, eller en delegat/annen tenant |
| `step_up_required` | økten er ikke enhetssignert |
| `kill_switch_active`, `connector_frozen` | nødbrems eller frys |
| `tool_failed:comparison_open` | en blind sammenligning er ikke dømt |
| `tool_failed:provider_not_available` | modellen er ikke konfigurert eller navnet har endret seg siden kjøringen ble startet |
| oppgaver med feilkoden `model_substituted` i rapporten | leverandøren svarte med et annet modellnavn (alias); regnes som feil, ikke som resultat. Konfigurer det fulle modellnavnet |
