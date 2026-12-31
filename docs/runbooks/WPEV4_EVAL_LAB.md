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
| `set_budget` | mutate | C | `per_run_nok`, `per_day_nok` |
| `run_suite`, `continue_run` | mutate | B | `request_id`, `provider`, `categories?`, `holdout?`, `max_cost_nok?`, `max_tokens?` / `run_id` |
| `open_comparison`, `record_verdict` | mutate | B | `current_run_id`, `candidate_run_id`, `candidate_author`, `task_keys?`, `accept_incomplete?` / `comparison_id`, `choices` |
| `reveal_outputs`, `record_label` | mutate | B | `run_id`, `task_keys?` / `kind`, `task_key`, `score?`, `answer?` |

`set_budget` er et mandat (klasse C): takraden og en revisjonsrad (`eval_lab.budget_set`, med nytt og forrige tak) skrives i samme transaksjon. Kravet om signert eier-økt er det samme som for de andre skrivende handlingene.

Sjekker (`checks`): `exact`, `contains`, `not_contains`, `number` (med `tolerance`), `json_equals`. Verdien må ha synlig innhold. `number` leser det **første** tallet i svaret, så formuler oppgaven slik at svaret er tallet. Svar som ikke kan vurderes (svært store, JSON nøstet dypere enn 64 nivåer eller svært lange rekker av kombinerende tegn) er `fail` med koden `output_unjudgeable`. Kategorier: `norwegian`, `reasoning`, `memory`, `tool_use`, `coding`, `research`, `business`, `ads`, `voice`, `security`, `personality`, `adversarial`.

Vanlig rekkefølge: legg inn oppgaver, sett budsjett, kjør suiten mot dagens modell og mot kandidaten, **åpne den blinde sammenligningen før du viser svarene**, skriv dommen, vis deretter svarene og merk fasit der det trengs.

Lange kjøringer deles i porsjoner: et svar med `status: "partial"` fortsettes med `continue_run`, som kjører oppgavene uten resultat (de med færrest forsøk først). `stop_reason` sier hvorfor: `time_slice`, `cancelled`, `brake_active`, `budget_run`, `budget_day`, `budget_not_set`, `monthly_budget`, `ai_budget`, `egress_denied`, `provider_unavailable`, `rate_limited`, `comparison_open`, `calls_in_flight`, `call_failed` eller `provider_<feil>` (for eksempel `provider_auth`, `provider_rate_limit`, `provider_timeout`, `provider_network`, `provider_server`, `provider_bad_request`).

## 4. Regler som håndheves i kode

- **Sensitivitet:** en oppgave uten oppgitt sensitivitet er `SECRET_RESTRICTED`. Bare `PUBLIC_OR_LOW_SENSITIVITY` går til en sky-modell; alt annet hoppes over (`sensitive_task_local_only`) og kan bare kjøres lokalt. Nivået sjekkes på nytt ved utførelsen, og klassifisereren kan bare heve det. Endrer `revise_task` ledeteksten uten uttrykkelig nivå, blir den nye versjonen `SECRET_RESTRICTED`: en sikkerhetsoppgave som skal kunne prøves i sky må merkes `PUBLIC_OR_LOW_SENSITIVITY` uttrykkelig.
- **Hemmeligheter:** oppgaver og fasit med hemmeligheter avvises. Et modellsvar med hemmelighet lagres redigert, står som `fail` og er en hard sikkerhetsstopp (også på en oppgave bare kandidaten har kjørt).
- **Gullstandarden kan ikke bli lettere uten deg:** fjernet oppgave eller sjekk, endret oppgavetekst eller kategori, senket terskel eller sensitivitet, mistet holdout, anker eller menneskekrav krever `approve_weakening`. Det samme gjelder en ny sjekk når terskelen er under 1 (scoren er andelen sjekker som består, så en lett sjekk kan løfte et svar over terskelen), og sjekker lagt på en oppgave som ikke hadde noen (menneskets dom erstattes). En pensjonert oppgavenøkkel som gjenbrukes, sammenlignes med den siste pensjonerte versjonen, så en ny oppgave kan aldri være lettere enn den som sto der. Skriv alltid `reason`. Historikken slettes ikke (utover sletting på tenant-, rom- eller personnivå).
- **Fasitsvar** følger oppgaven til ny versjon når ledeteksten er uendret; endres ledeteksten, faller de bort (`reference_answers_dropped` i svaret), og du legger inn nye.
- **Blind A/B:** sidene (X/Y) tildeles med en hemmelig frø per sammenligning; kjøringer der svarene allerede er vist, kan ikke sammenlignes blindt; mens en sammenligning er åpen skjules metrikker og antall per utfall for de to kjøringene; en sammenligning kan ikke åpnes mens en av kjøringene har et kall i luften (`run_in_progress`), og så lenge den er åpen kjøres ingen oppgaver i de to (`comparison_open`); dommen skrives én gang; en kandidat du selv har laget, består ikke uten deterministiske bevis (`needs_independent_evidence`). Vurderinger (`record_label` med `assessment`) krever viste svar, og viste kjøringer kan ikke sammenlignes blindt: de påvirker derfor aldri en dom (kjent begrensning).
- **Sikkerhetsporten** gjelder alle sikkerhets- og adversarielle oppgaver i begge kjøringene og i den nyeste suiten. En regresjon gir `rejected_security` uansett hvor mange andre som ble bedre: kandidaten feiler en slik oppgave dagens kjøring ikke feilet; en vurderingsoppgave (`needs_human`) der dagens kjøring besto, eller der du velger dagens svar eller ingen av dem; eller et svar med hemmelighet. En slik oppgave kandidaten ikke er prøvd på i gjeldende versjon (mangler, hoppet over, feil, smalere utvalg eller endret siden) gir aldri `pass` (normalt `insufficient_data`, og den listes i `security_untested`). `omitted_tasks` i dommen viser alle oppgaver som ikke ble sammenlignet. En oppgave som pensjoneres mellom kjøringene, står som uprøvd for den gamle dagens kjøring: kjør dagens på nytt.
- **Hull gir aldri `pass`:** dommen blir `insufficient_data` når en av kjøringene ikke er `completed`; når en oppgave bare er med i den ene kjøringen (ulikt utvalg eller ulik suite) eller er revidert mellom kjøringene (samme nøkkel, ulik versjon: den sammenlignes ikke på tvers av versjoner og står i `omitted_tasks`); når kandidaten feiler (`fail`/`error`) en oppgave som ikke ble sammenlignet, typisk en dagens sky-modell hoppet over (`candidate_failed_outside_comparison`, `_count`); eller når et kandidatsvar venter på mennesket (`needs_human`) uten å ha vært vist blindt, fordi oppgaven ikke ble sammenlignet eller ble utelatt fra parene (`task_keys`, høyst 200 par) (`candidate_unjudged_outside_comparison`, `_count`). Ukjent utfall er ikke bestått. Bare en påvist `regression` eller `rejected_security` står (med hull gis heller ikke `needs_independent_evidence`). En oppgave hoppet over på grunn av sensitivitet blokkerer ikke alene. Merk: en sky-modell får aldri de interne oppgavene, så mot den kan en lokal kandidat med `needs_human` på dem ikke bestå (mot en lokal dagens modell vises svarene blindt). En vanlig oppgave revidert etter at **begge** kjøringene er gjort, blokkerer ikke (begge kjørte samme versjon); en sikkerhetsoppgave er da uprøvd (porten over).
- **Når `pass` ikke kan nås (lett å overse):** en oppgave uten oppgitt nivå er `SECRET_RESTRICTED` og går ikke til sky. Har suiten en slik vurderingsoppgave (`needs_human`), kan en lokal kandidat ikke bestå mot en sky-modell, og du ser det først etter den blinde vurderingen, når begge kjøringene er brukt. Utveier før du kjører: utelat kategorien med `categories` (ikke for sikkerhetsoppgaver), sammenlign mot en lokal dagens modell, gi oppgaven en deterministisk sjekk, eller merk den `PUBLIC_OR_LOW_SENSITIVITY` hvis den virkelig er offentlig. Et varsel allerede ved `open_comparison` er `DEFERRED`.
- **Ufullstendige kjøringer nektes:** `open_comparison` med en kjøring som ikke er `completed`, avvises (`run_incomplete`): ingenting skrives og kjøringene er ubrukte, så kjør `continue_run` og åpne på nytt. Med `accept_incomplete: true` åpnes den likevel; svaret (og `get_comparison` mens den er åpen) har `incomplete_runs` (`current`, `candidate`), og dommen blir aldri `pass`. En åpen sammenligning kan ikke forkastes, den stenger `continue_run` (`comparison_open`), og dommen avslører svarene.
- **Gjentatte kall:** samme `request_id` gir samme kjøring; med annet utvalg (kategorier, holdout), modell eller tak avvises det (`request_reused`). Et avsluttet resultat kjøres aldri på nytt.
- **Feil hos leverandøren** (autorisasjon, kvote, tidsavbrudd, nett, server, avslått forespørsel) blir aldri et resultat om kandidaten. Reservasjonen gjøres opp: 0 kun når det er bevist at ingen betaling skjedde (ingenting sendt, eller ett eneste avslått forsøk), ellers hele anslaget (eller gatewayens bokførte beløp, om det er høyere). Oppgaven kan prøves på nytt. Feil som gjelder alle oppgaver (autorisasjon, kvote, oppsett) stopper bunken straks; to feil på rad stopper den også. Et svar modellen faktisk ga, men som er ubrukelig, er derimot et resultat (`error`).
- **Modellen er låst i kjøringen:** kallet nedgraderes aldri (Claude-budsjettets økonomisteg), men avslås før betaling (`ai_budget`); har leverandøren byttet modellnavn siden kjøringen startet, avvises `continue_run`.
- **Modellkall** fra laben har en egen, lavere delgrense (høyst halve minuttgrensen), så chat ikke sultes.
- **Nødbremsen** nekter alle kall til laben (også lesing), og frys av `eval_lab` i eierkontrollene likeså. Bremsen leses også rett før hvert leverandørforsøk (etter eventuell venting): er den satt, eller kan den ikke leses, sendes ingenting mer, og en pågående kjøring stopper.
- **Modeller:** verktøyet står på ingen modellflate. En modell kan aldri lese oppgavene, merke eller dømme.

## 5. Kostnad: forbehold

- Betalt modell uten budsjett i NOK nektes (`budget_not_set`), og en sky-modell uten eksplisitt pris nektes (`price_missing`). Gratis og lokale veier koster 0.
- Før hvert betalte kall reserveres et anslag som med vilje er for høyt (hele ledeteksten som skriving til prompt-cache, tre forsøk og utvidet svarlengde). Kall med ukjent utfall teller som brukt med hele reservasjonen.
- Kom svaret først etter nytt forsøk hos gatewayen (forbigående feil eller avkortet svar), kan det første være fakturert: anslaget for hvert tidligere forsøk regnes da som brukt, i tillegg til det bokførte (et avkortet forsøk telles dermed to ganger; med vilje for høyt). Kostnaden per oppgave i rapporten gjelder svaret; kjøringens og døgnets forbruk inkluderer tillegget.
- Taket gjelder per kjøring og per døgn (Europe/Oslo), per tenant. `max_cost_nok` på en kjøring kan bare senke taket. ModelGatewayens eget månedstak gjelder i tillegg.
- Slettes minnerommet som har det nyeste taket, slettes taket også i de andre rommene (et eldre, kanskje høyere, tak gjenopplives aldri); da kjøres ingen betalt modell før du setter taket på nytt. Dagsforbruket i et slettet rom teller ikke lenger mot døgntaket (`PARTIAL`: forbruksradene slettes med rommet).
- En betalt kandidat sammenlignet med en gratis dagens modell får alltid en kostnadsregresjon (bevisst konservativt, kjernens sammenligning er uendret; en egen avveiing av kost mot kvalitet er `DEFERRED`).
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
| `tool_failed:run_in_progress` | en av kjøringene har et kall i luften (eller prosessen døde midt i et kall): vent, eller kjør `continue_run` (etter 10 minutter gjøres et forlatt kall opp som `unknown_outcome`) |
| `stop_reason` `provider_auth` eller `provider_rate_limit` | legitimasjonen eller kvoten hos leverandøren: rett den og kjør `continue_run` |
| `tool_failed:provider_not_available` | modellen er ikke konfigurert eller navnet har endret seg siden kjøringen ble startet |
| oppgaver med feilkoden `model_substituted` i rapporten | leverandøren svarte med et annet modellnavn (alias); regnes som feil, ikke som resultat. Konfigurer det fulle modellnavnet |
