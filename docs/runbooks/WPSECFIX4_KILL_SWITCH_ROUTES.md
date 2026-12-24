# WP-SECFIX4 - nødbrems (kill switch) på rutenivå og for planlagte kjøringer i api-prosessen

**Status: BYGGET OG KOBLET (`WIRED`) i api-prosessen, IKKE VERIFISERT (`NOT VERIFIED`) på eierens NAS/host.** Alt under er testet mot embedded Postgres og mot den EKTE `apps/api/src/main.ts` startet som egen prosess (flyttest, se §9);
ingen produksjonskjøring, ingen ekte leverandørkall og ingen ekte enhet er brukt. Ingen nye flagg, ingen migrasjon, ingen ny avhengighet. Hva som IKKE er dekket står i §7 (`DEFERRED`/`PARTIAL`).

## 1. Hva var hullet, og hva er bygget

Policy Gateway nekter alt (unntatt selvgjenoppretting) mens den durable kill switchen er på (`SECURITY_MODEL.md` §8) - men bare for kall som GÅR gjennom `ToolGateway`/`policy.authorize`. Skrive-ruter og planlagte kjøringer som går rett til et domene
så aldri bremsen. Dette arbeidet gir dem den SAMME bremsen (samme durable kilde, `owner_control_state`, lest per forespørsel/kjøring, aldri en cache).

**Omfanget er api-prosessen.** Worker-containeren (`apps/api/src/worker-main.ts`) er en egen prosess og STANDARD-dreneren av den utførende oppgavekøen (D-433): den tømmer køen hvert 2. sekund og er **IKKE bremset i denne pakken** (**DEFERRED**, oppfølging `SECFIX4b`, se §7).
Verktøykall fra oppgavene nektes av Policy Gateway, men modellkall og sandkassearbeid for oppgaver som allerede ligger i køen er IKKE verifisert stoppet. Ingen del av denne siden skal leses som at worker-containerens oppgavekø er stanset; det som stanses er api-prosessens egen drenering (`executive-drain` og dev-ruten `/worker/tick`).

| Del | Kapabilitet | Status | Merknad |
|---|---|---|---|
| Register | `config/security/kill-switch-routes.json`: HVER skrive-rute (POST/PUT/PATCH/DELETE) og HVER planlagt kjøring i api-prosessen med nøyaktig én klasse | WIRED | 135 ruter, 47 jobber; leses og valideres ved oppstart (ugyldig/manglende fil stopper oppstarten: `kill_switch_register_invalid`) |
| Rutebrems | `effect`-ruter avvises med 503 FØR noe skrives eller køes; `config`-ruter virker og bærer `kill_switch` i svaret; `stop`-ruter virker alltid | WIRED | `apps/api/src/kill-switch-brake.ts`, krokene i `apps/api/src/server.ts` (`resolveFromGrant` og dev-ruten `/worker/tick`) |
| Fail closed | bryteren kan ikke leses (feil, ugyldig svar, intet svar innen fristen på 3 sekunder) eller er ikke koblet inn: `effect` nektes (`kill_switch_unreadable`), planlagte `effect`-kjøringer hoppes over | WIRED | tvil er alltid `effect`; en skrive-rute som mangler i registeret behandles som `effect`. Fristen (`BRAKE_READ_TIMEOUT_MS`) er en fast konstant uten miljøvariabel. Avslaget kommer etter fristen (3 s) når poolen har ledige tilkoblinger; når alle poolens tilkoblinger er opptatt av ventende lesinger kan avslaget i stedet komme først når databasens tilkoblingsfrist utløper (standard 30 s i produksjon; en konfigurasjon uten grense gir ingen grense), og revisjonsraden for avslaget kan utebli; fail closed gjelder uansett (ingen bivirkning, 503). En planlagt kjøring venter høyst fristen på lesingen. Å avgrense ventetiden på revisjonsskrivingen i avslaget er **DEFERRED** (`SECFIX4b`/hygienepakken, §7) |
| Planlagte kjøringer i api-prosessen | `effect`-kjøringene hoppes over med logglinjen `sweep_skipped_kill_switch` | WIRED | `underBrake` i `apps/api/src/main.ts`, `apps/api/src/comms-wiring.ts` (svar-sveipet) og `executiveDrainTick` i `apps/api/src/kill-switch-brake.ts` (api-prosessens egen drenering, startet fra `main.ts`) |
| Worker-containeren (`worker-main.ts`) | drain-løkke, vakthund, kostnadsvarsler | **DEFERRED** (`SECFIX4b`) | IKKE bremset her: køen tømmes hvert 2. sekund uten bremse; verktøykall nektes av Policy Gateway, resten er IKKE verifisert stoppet (§7) |
| Vakt | vakttest feller en skrive-rute eller en jobb som mangler i registeret, og feller en `effect`-jobb uten `underBrake` | WIRED (CI-port) | `apps/api/test/secfix4-register-guard.test.ts` (NAIV kildeskanning: fanger en uaktsom endring, ikke en bevisst omgåelse) |
| Flater | `kill_switch`-feltet i `config`-svar (kun til eieren) er et HINT slik at en flate kan kreve typet bekreftelse | **NOT_BUILT** (flaten) | ingen flate leser feltet ennå; se §7 |

## 2. Klassene og hva som skjer når bremsen er PÅ

| Klasse | Betydning | Ruter | Jobber |
|---|---|---|---|
| `effect` | starter jobb/opptak/utsendelse/leverandørkall utenfor databasen (eller åpner et henteoppdrag for en agent), ELLER utvider tilgang, eksponering eller fullmakt (deling, delegering, medlemskap, nye koblinger) | avvises: `503 {"error":"effect_blocked","reason":"kill_switch_active","request_id":...}` FØR noe skrives eller køes | hoppes over med logg, kjøringen regnes som fullført for dagen (se §5) |
| `config` | ren konfig/tilstand i Jarvis (kun databasen) som IKKE utvider tilgang, eksponering eller fullmakt | virker; objektsvaret får `kill_switch: "active"` (eller `"unreadable"`), men KUN når den autentiserte identiteten er eieren | - |
| `stop` | reduserer risiko (fjerne, trekke tilbake, avslå, slette etter retensjon) | virker alltid, ingen bremseavhengighet | kjører som før |
| `read` | leser kun | uberørt | kjører som før |
| `guarded` | håndheves allerede nedstrøms (`ToolGateway.execute`, `policy.authorize` eller egen stoppvakt); `enforced_by` i registeret peker på punktet | uberørt (ingen dobbelthåndtering) | kjører som før |
| `inbound` | leverandørsignert innkommende hendelse (webhook), passivt inntak | svaret endres aldri av bremsen | - |
| `exempt` | MÅ virke under bremsen for at eieren ikke skal bli utestengt eller overvåkingen slukkes; `why` er obligatorisk | uberørt | kjører som før |

Alt i tabellen gjelder api-prosessen. «Hoppes over» betyr at api-prosessens egen kjøring ikke utføres; det sier ingenting om worker-containeren (§1, §7).

Svaret ved avvisning er bevisst klientsikkert: kun `error`, `reason` og `request_id` (aldri intern tilstand). En avvist forespørsel revideres best-effort (`tool.denied`/`DENY`, `tool_id` `api_route`, handling `<METODE> <sti>`); en
revisjonsfeil endrer ALDRI avgjørelsen. Avvisningen skjer ETTER autentisering (ingen bremsetilstand lekker til uautentiserte) og FØR noen domeneoperasjon, så validering, lagring og køing aldri rekker å kjøre.

`kill_switch`-markøren legges kun på objektsvar fra `config`-ruter (også feilsvar), aldri på lister/tall, aldri på `stop`/`read`/`guarded`, aldri med bremsen AV (svarene er da byte-like som før), og et svar som allerede har en `kill_switch`-nøkkel overstyres aldri.
Markøren settes KUN når den autentiserte identiteten er eieren, med samme eier-port som `owner_required` (`ApiDeps.ownerGate`): en ikke-eier, en delegert identitet, en annen persons enhet, en forespørsel uten identitet og en drift uten eier-port får aldri markøren, selv om ruten virker likevel. Er portens svar ikke nøyaktig `true` eller kaster den, regnes identiteten som ikke-eier. Avvisningen av `effect`-ruter er uendret og lik for alle.
Markøren legges kun på RENE objekter (en literal eller et objekt uten prototype, uten egen `toJSON`): en klasseinstans, en `Date`, et `Map` eller et objekt med egen serialisering returneres uendret uten markør, fordi en kopi ville mistet prototype og `toJSON` og dermed endret svaret.

## 3. Rutene (alle er POST) - rute, klasse, oppførsel

Registeret er fasit (`config/security/kill-switch-routes.json`, `why` per rute). Under står hver rute på sin klasse; vakttesten `apps/api/test/secfix4-runbook-sync.test.ts` feller at denne listen og registeret går fra hverandre.

### 3.1 `effect` (10): avvises med 503 mens bremsen er på

| Rute | Hvorfor `effect` | Mens bremsen er PÅ |
|---|---|---|
| `/vision/capture/request` | åpner et opptaksoppdrag (rad i `vision_capture_requests`) som en enhet henter og utfører | 503 `effect_blocked`; ingen rad skrives, ingen oppdrag finnes for enheten |
| `/vision/capture/pending` | enhetens hentepunkt for opptaksoppdrag | 503; ingen oppdrag leveres til enheten (opptakskøen i databasen står urørt og leveres når bremsen er av) |
| `/vision/capture/upload` | lagrer bildet og sender det til modellen (klassifisering) | 503; ingenting lagres, ingen modellkall |
| `/worker/tick` | KUN dev (`enableDevRoutes`): kjører køen én runde uten grant | 503; køen kjøres ikke fra denne ruten (rutesjekken kjører uten grant). Gjelder bare denne ruten, ikke worker-containeren (§7) |
| `/personal/family/bootstrap` | oppretter eierens familiekrets: utvider tilgang eller eksponering | 503; ingen medlemsrad |
| `/personal/family/invite` | oppretter en invitasjon til kretsen | 503; ingen invitasjon |
| `/personal/family/invitation/accept` | aksepterer en invitasjon og blir medlem | 503; invitasjonen blir stående ventende, ingen medlemsrad |
| `/personal/family/data-tenant` | velger hvilken tenant delt innsyn leses fra | 503; valget er uendret |
| `/personal/family/share/grant` | gir innsyn til en annen | 503; ingen deling |
| `/personal/family/delegation/grant` | gir en annen fullmakt til å handle på vegne av prinsipalen | 503; ingen delegering |

De seks familieutvidende rutene avvises i den GENERELLE rutekroken (etter at grantet er verifisert, FØR trinn-opp-kravet og domenelogikken i håndtereren): en autentisert sesjon uten steg-opp får derfor 503 med bremsen på og 403 `step_up_required` med bremsen av (samme avveining som for en ikke-eier, se §7).
Det som REDUSERER tilgang virker alltid med bremsen på (`stop`, §3.3): tilbakekalle deling og delegering, trekke tilbake eller avslå en invitasjon, fjerne et medlem, forlate kretsen.

### 3.2 `config` (19): virker, svaret bærer `kill_switch`

`/owner/business-tenants`, `/owner/identity-links`, `/incidents/create`, `/incidents/evidence/add`, `/incidents/diagnosis/create`, `/vision/cameras/register`, `/vision/cameras/update`, `/vision/retention/set`,
`/situations/signals/subscriptions/subscribe`, `/situations/signals/subscriptions/set-enabled`, `/situations/signals/quiet-bypass`, `/situations/signals/feedback`, `/situations/signals/rule-tuning/reset`,
`/tool-ledger/resolve`, `/personal/health/ingest`, `/personal/family/list/create`, `/personal/family/list/item/add`, `/personal/family/list/item/done`, `/personal/family/event/create`.

**Flere handlinger på én sti.** To av disse rutene har handlinger som bare delvis er rene konfig: `/owner/identity-links` (`preview`, `revoke` og `list` virker under bremsen; `link` kobler en ekstern identitet til en person og AVVISES) og
`/owner/business-tenants` (`preview` virker; `provision` oppretter en ny tenant og AVVISES). Håndtereren kaller `brakeExpandingAction` (`apps/api/src/kill-switch-brake.ts`) ETTER autentisering, eier og steg-opp og FØR bekreftelsen og FØR noe skrives:
samme 503 `effect_blocked`, samme logglinje (`effect_route_refused_kill_switch`, med `#link`/`#provision` bak stien) og samme revisjonsrad som en effekt-rute, og samme lesing av bremsen (én per forespørsel). Uten bremsekobling eller ved lesefeil nektes de to handlingene (fail closed).
En sesjon uten steg-opp får 403 `step_up_required` både med bremsen på og av (steg-opp kommer før bremsen i disse to håndtererne).

**Gjennomgang av alle `config`-ruter (F1c).** Hver rute er lest mot spørsmålet «utvider den tilgang, eksponering, fullmakt eller legitimasjon?». Funnet og flyttet til `effect` (§3.1): de seks familieutvidende rutene. Funnet og bremset i håndtereren: de to handlingene over.
Gjennomgått, ingen flere: hendelsesregisteret (tre ruter: rader i Jarvis' egen database), kamerakonfigurasjon og retensjon (tre: konfig og lagringstid, selve opptaket er `effect`), signalabonnement og -innstillinger (fem: levering skjer via gatewayen), ledger-avgjørelsen (én:
registrerer eierens manuelle avgjørelse og kaller aldri en leverandør; en eventuell ny kjøring går uansett gjennom gatewayen), helseinnmating (én: enhetssignert inntak av egne data), og familiens lister, listepunkter og hendelser (fire: delt innhold uten endring av hvem som har tilgang; en «på vegne av»-handling krever en delegering, og den kan ikke gis under bremsen).
Innrullering av en ny enhet står i klassen `exempt` (§3.4) og virker også med bremsen på, med vilje; om den skal bremses er eierens beslutning (§7).

### 3.3 `stop` (9): virker alltid

`/vision/cameras/remove`, `/situations/signals/subscriptions/remove`, `/personal/family/invitation/revoke`, `/personal/family/invitation/decline`, `/personal/family/member/remove`, `/personal/family/leave`,
`/personal/family/share/revoke`, `/personal/family/delegation/revoke`, `/personal/family/event/cancel`.

### 3.4 `exempt` (9): virker alltid, `why` i registeret

`/session/authorize`, `/voice/session/authorize`, `/devices/challenge`, `/devices/register`, `/session/switch-org` (utestenger eieren hvis de nektes: forutsetning for å få en sesjon og slå bremsen av), og
`/recovery/request`, `/recovery/confirm`, `/recovery/cancel`, `/recovery/contact/cancel` (gjenoppretting av tapt enhet; **TVIL**, se §7: varselet er en utsendelse over uavhengige alarmkanaler, men å nekte det utestenger eieren).

### 3.5 `inbound` (9): svaret endres aldri

`/webhooks/stripe`, `/webhooks/vipps`, `/webhooks/neonomics`, `/webhooks/wallester`, `/webhooks/product-usage`, `/webhooks/comms/slack`, `/webhooks/comms/meta`, `/webhooks/comms/twilio`, `/webhooks/comms/telnyx`.

### 3.6 `guarded` (31): bremsen håndheves allerede nedstrøms

`/chat`, `/runrate/maintenance`, `/owner-controls/connector-credentials`, `/owner/memory-data`, `/confirmations`, `/finance/actions`, `/memory/proposals`, `/executive/mutate` (inkl. å slå bremsen av/på: selvgjenoppretting virker under bremsen),
`/governance/mutate`, `/tasks/submit`, `/comms/action`, `/tools/critical-demo`, `/incidents/transition`, `/deployments/ingest/github`, `/incidents/evidence/acquire_logs`, `/incidents/repair`, `/infra/execution/mutate`,
`/infra/cloud/mutate`, `/growth/mutate`, `/growth/experiments`, `/infra/recovery/attempt`, `/infra/pause`, `/infra/resume`, `/infra/degrade`, `/personal/actions/mutate`, `/personal/actions/reconcile`,
`/personal/dav/list`, `/personal/dav/get`, `/personal/dav/create`, `/personal/dav/update`, `/personal/dav/delete`.

### 3.7 `read` (48): uberørt

`/chat/jobs`, `/brief`, `/executive/query`, `/control/centers`, `/control/center`, `/runrate/query`, `/value/query`, `/infra/overview`, `/governance/query`, `/comms/preview`, `/incidents/get`, `/incidents/list`,
`/incidents/correlate`, `/incidents/correlate/db`, `/incidents/diagnosis/list`, `/infra/execution/get`, `/infra/cloud/read`, `/growth/read`, `/growth/writes/list`, `/observability/docker/status`, `/infra/status`,
`/vision/cameras/list`, `/vision/status`, `/vision/last-seen`, `/vision/inventory`, `/vision/retention/get`, `/owner/surfaces`, `/situations/signals/subscriptions/list`, `/situations/signals/status`, `/situations/signals/log`,
`/situations/signals/assessments`, `/situations/signals/simulate`, `/situations/signals/rule-tuning`, `/tool-ledger/queue`, `/personal/actions/preview`, `/personal/actions/read`, `/personal/actions/list`,
`/personal/finance/read`, `/personal/family/topology`, `/personal/family/circle`, `/personal/family/invitations`, `/personal/family/shares`, `/personal/family/shared/read`, `/personal/family/delegations`,
`/personal/family/lists`, `/personal/family/list/items`, `/personal/family/events`, `/personal/dav/collections`.

## 4. Planlagte kjøringer i api-prosessen (47)

En `effect`-kjøring går via `underBrake(killSwitch, "<jobb>", ...)`: bremsen leses ved HVER kjøring; PÅ eller ulesbar = kjøringen hoppes over (ingen leverandørkall, ingen skriving), kallet fullfører normalt og én logglinje navngir jobben:
`{"msg":"sweep_skipped_kill_switch","job":"<jobb>","reason":"kill_switch_active"|"kill_switch_unreadable"}`. Samme konvensjon som `sweep_skipped_owner_pause` (en bevisst pause er ikke en feil, gir ingen eskalering og ingen nytt forsøk).
`underBrake` svarer om jobben kjørte (`true`) eller ble hoppet over (`false`); de åtte DAGLIGE effekt-jobbene bokfører et hopp i `scheduler_state` (se «Kjent begrensning» under), intervall- og kick-jobbene ignorerer svaret.

| Klasse | Jobber |
|---|---|
| `effect` (11) | `stripe-payment-sync`, `vipps-payment-sync`, `neonomics-sweep`, `wallester-sweep`, `finance-reconcile-sweep` (leverandørkall uten bremsereferanse før), `memory-retention-sweep`, `memory-reembed-sweep`, `memory-reembed-boot-kick` (modell-/embeddingkall), `evolution-radar-sweep` (eksterne kilder), `executive-drain` (kun med `JARVIS_API_DRAINS_EXECUTIVE=true`; intervall 2 s, loggen dempes til høyst hvert 15. minutt, men en ny pause logges med en gang etter at jobben har kjørt), `comms-reply-sweep` (åpne oppfølginger uten gateway) |
| `guarded` (11) | `daily-brief`, `business-weekly-brief`, `situation-sweep`, `business-events-sync`, `conversation-graph-sync`, `support-inbox-sync`, `connector-health-sweep`, `follow-up-push`, `telegram-command-poller`, `situation-signals`, `vision-poller` (Home Assistant-polling, egen vakt før hver polling: bryter, frosset connector, tilbakekalt token) |
| `config` (11) | `finance-spend-integrity-sweep`, `business-open-loop-sweep`, `business-scoring-recalc`, `growth-action-recommendation-sweep`, `evolution-outcome-ledger-sweep`, `memory-resensitize-sweep`, `memory-profile-sweep`, `tool-ledger-reconcile`, `chat-job-delivery-sweep`, `incident-producers`, `connections-event-queue` |
| `stop` (8) | `location-retention-sweep`, `health-retention-sweep`, `vision-retention-sweep`, `vision-maintenance-sweep`, `operational-retention-sweep`, `policy-decision-retention-sweep`, `vision-light-maintenance`, `comms-retention-sweep` |
| `exempt` (5) | `uptime-heartbeat`, `worker-registry-heartbeat`, `recovery-sweep`, `security-events-outbox`, `claude-budget-alerts` (stillhet er alarmen, så de må fortsette) |
| `read` (1) | `device-registry-refresh` |

**Bevisst valg: retensjonsjobbene kjører under bremsen.** De åtte `stop`-jobbene (retensjon og vedlikehold) fortsetter med bremsen på. Å slette utløpte data er ikke en utadrettet effekt (ingenting sendes, ingenting kjøpes, ingen tredjepart berøres), og sletting reduserer risiko. Eieren kan reversere valget for en enkelt jobb (flytte den til `effect`); det er et eget valg, ikke gjort her.
Jobber der klassen alene kan villede, med det som faktisk skjer:
- `vision-maintenance-sweep` (`stop`): den fulle kjøringen kan i tillegg kalle `embeddings.backfillMissing` mot det lokale/private embedding-endepunktet (ingen nettverkskall for den lokale hash-modellen `local-hash-v1`). Klassen er `stop` fordi retensjonen MÅ kjøre.
- `evolution-outcome-ledger-sweep` (`config`): har to deler, begge kun mot databasen og uten leverandørkall: føring av avgjorte vekst-eksperimenter inn i utfallslageret, og sletting av beslutningstrær eldre enn oppbevaringshorisonten. Sletting hører til `stop`-klassens begrunnelse (sletting reduserer risiko), så jobben kjører også med bremsen på; den er plassert i `config` fordi føringsdelen skriver nye rader.
- `chat-job-delivery-sweep` (`config`): leverer meldingen i samtalen og varsler også eierens Telegram via gatewayen (`telegram.notify`, nektes av Policy Gateway med bremsen på). Leveringen merkes som utført FØR varselet sendes, så et nektet varsel går tapt og sendes ikke på nytt (meldingen i samtalen er lagret).
- `telegram-command-poller` (`guarded`): kommandoene går via samtalemotoren; alle verktøykall nektes med bremsen på, men selve modellkallet er IKKE bremset (**PARTIAL**, samme som `/chat`, §7).
- `claude-budget-alerts` (`exempt`): startes KUN av `worker-main.ts` (worker-containeren), ikke av api-prosessen. Den står her for fullstendighet og er ikke bremset i denne pakken.

**Kjent begrensning (bevisst): en hoppet daglig sveip tas IKKE igjen, men den ser ikke lenger normal ut.** De åtte daglige effekt-jobbene hopper over dagens kjøring når bremsen er på (eller ikke kan leses) ved planlagt tid, og dagen avsluttes uten nytt forsøk. Slås bremsen av senere samme dag, kjører jobben først neste planlagte dag: det finnes ingen automatisk innhenting (å legge til en gjentakelse ved frigjøring er et eget valg for eieren, §8).
`scheduler_state` får `completed_at` OG den faste markøren `last_error = 'skipped_kill_switch'` (ingen migrasjon). Leserne sammenligner `last_error` mot den faste markøren; de forutsetter ikke at `last_error` er tom for en jobb som kjørte: en jobb som kjørte etter et feilet forsøk kan ha en gammel `last_error` uten at den er en markør (`markCompleted` tømmer den ikke; eksisterende atferd).
Markøren skiller IKKE «bremsen er PÅ» fra «bremsen kunne ikke leses»: begge bokføres som en hoppet dag uten nytt forsøk (uendret: også før markøren fantes hoppet en ulesbar bryter over og fullførte dagen), og merkelappen kan villede: «hoppet over av nødbremsen» står også når bremsen aldri var på, men ikke kunne leses i tide. Å la daglige jobber kaste ved ulesbar (som gir nytt forsøk) eller å bruke en egen markør for ulesbar er **DEFERRED** (`SECFIX4b`/hygienepakken, §7). Markøren leses slik:
- selvdiagnosen (`scheduled_jobs`) nevner jobben som «hoppet over av nødbremsen» og gir DEGRADED (aldri OK; selve hoppet gir ikke DOWN, men en ekte feil gir fortsatt sin egen, strengere status);
- helse-leseren (`scheduler-health.ts`) har en egen liste `skipped` (jobb, dato, årsak); den hoppede dagen teller ikke som fullført og er aldri `gave_up`, `retry_pending`, `stalled` eller `lost_previous_day`;
- kontrollsentrenes jobbvisning (integrasjon, minne, personvern, drift) viser en advarsel «hoppet over av nødbremsen», og «sist fullført» er den siste VANLIGE fullføringen;
- morgenbriefen tar den ikke med (ingen feil å melde; eieren valgte pausen), og hendelsesprodusenten lar en hoppet dag aldri løse en åpen hendelse om en jobb som ga opp (jobben kjørte ikke);
- verdisenteret og vedlikeholdsplanen (EV-19, `apps/api/src/evolution-source.ts`) bruker bare `connector-health-sweep` og `daily-brief` fra denne tabellen; begge er `guarded`, hoppes aldri over av bremsen og er derfor uendret.
`executive-drain` og `comms-reply-sweep` tar derimot igjen ved neste tikk (køen og de idempotente oppfølgingene ligger der fortsatt). Den samme konvensjonen (pause er ikke feil, ingen nytt forsøk) gjelder `sweep_skipped_owner_pause`.

## 5. Slik holdes registeret riktig (ny rute eller jobb)

1. Legg ruten/jobben i `config/security/kill-switch-routes.json` med nøyaktig én klasse og en kort `why`. **Tvil er `effect`.** `guarded` krever `enforced_by` (punktet som faktisk nekter med bremsen på). En `effect`-jobb krever `"gate": "underBrake"` og et `underBrake(killSwitch, "<jobb>", ...)`-kall. Parseren håndhever begrunnelsen og porten allerede ved oppstart (ikke bare vakttesten): en `effect`- eller `exempt`-oppføring uten `why`, en `effect`-jobb uten `gate: "underBrake"` og en `guarded`-oppføring uten `enforced_by` stopper api-prosessen med `kill_switch_register_invalid`.
2. Legg ruten på samme klasse i listen i §3 (eller jobben i §4): `secfix4-runbook-sync.test.ts` feller avvik.
3. En `effect`-rute får en rad i `apps/api/test/secfix4-effect-routes.test.ts` (rød probe: bremsen PÅ gir 503 og ingen bivirkning; bremsen AV gir uendret svar).
4. En skrive-rute som mangler i registeret avvises av bremsen (fail closed) OG feller `secfix4-register-guard.test.ts`. Registeret er en kildeskanning (naiv): en rute bygget dynamisk fra en variabel fanges ikke - hold rutenavn som bokstavelige strenger.

**Hva kildeskanningen dekker (og ikke dekker).** Vakten er en CI-port mot uaktsomhet, ikke et bevis mot en bevisst omgåelse.
- Rutefiler: stiene leses fra `ROUTE_FILES` i vakttesten, og en `handleXxxRoute` som `server.ts` importerer fra en fil utenfor listen feller testen. I disse filene er en rutesti som malstreng (backtick) eller som sammensatte strenger FORBUDT (vakten feller med forklaring), og prefiksruting (`startsWith` med en sti) og suffiksruting er festet til en fast liste som må utvides bevisst. Stiene kan ha stor bokstav, punktum og prosent; en slik sti kan ikke stå i registeret og feller derfor testen i stedet for å gli forbi.
- En skrive-metode på samme linje som en sti som ellers kun er en GET-side feller testen. Samme kombinasjon fordelt over flere linjer fanges IKKE (**PARTIAL**: den naive skanningen ser kun én linje om gangen).
- Planlagte kjøringer: ALLE filer under `apps/api/src` skannes (ikke bare `main.ts`; `worker-main.ts` er utenfor omfang, §7). Antall referanser til `setInterval` (også via alias) og `setTimeout`, `new DailyScheduler(` og hver `startXxx(`-starter er festet per fil; en ny forekomst i en annen eller ny fil feller testen til den er vurdert og registrert.
- Det som IKKE er synlig: en jobb som startes INNE I en modul (`modules/**`) er bare synlig gjennom api-ledningens egne start-kall (listen i testen, f.eks. `startVisionPoller`). Starter en modul en tidtaker uten at api-koden kaller en `startXxx`, ser vakten det ikke (**PARTIAL**).

## 6. Slik verifiserer eieren på NAS-en (NOT VERIFIED - utføres av eieren; kun testdata, ingen ekte opptak/utsendelse)

Disse trinnene er IKKE kjørt av noen. De bruker kun eierens vanlige kontroll og lesing av containerloggen; ingen verdier skal limes inn i chat.
0. Bekreft FØRST at api-imaget inneholder registeret (uten det stopper api-prosessen ved oppstart med `kill_switch_register_invalid`): `docker compose -f infra/local/docker-compose.yml exec api ls -l /app/config/security/kill-switch-routes.json` skal vise filen. `api.Dockerfile` kopierer `config/` til `/app/config`, `.dockerignore` utelater den ikke, og koden leser den tre nivåer opp fra `apps/api/src`; en statisk test (`secfix4-register-guard.test.ts`) låser alle tre. Selve imaget er IKKE bygget eller undersøkt her: **NOT VERIFIED** inntil dette trinnet er kjørt.
1. Slå bremsen PÅ med eierens vanlige kontroll (`/executive/mutate`, handling `activate_kill_switch`, med en begrunnelse). Forventet: 200.
2. Prøv en `effect`-rute som ufarlig test (krever `JARVIS_VISION_ENABLED=on`; ellers finnes `/vision/*` ikke og ruten gir 404): `/vision/capture/request` skal gi 503 `effect_blocked` (`kill_switch_active`), og `vision_capture_requests` skal ikke få en ny rad.
3. En `config`-rute (f.eks. `/vision/cameras/update`) skal fortsatt virke og svaret skal ha `kill_switch: "active"` når kallet gjøres med eierens egen sesjon; en `stop`-rute og `/session/authorize` skal virke.
4. Les api-loggen: `effect_route_refused_kill_switch` for avvisningen; med `JARVIS_API_DRAINS_EXECUTIVE=true` kommer `sweep_skipped_kill_switch` med `job: "executive-drain"` innen et par sekunder (deretter høyst hvert 15. minutt).
5. Slå bremsen AV (`deactivate_kill_switch`, selvgjenoppretting virker under bremsen). Forventet: 200, `effect`-ruten virker igjen og `kill_switch`-feltet er borte.
6. Daglige sveip: sjekk `sweep_skipped_kill_switch` for jobbnavnet i loggen ved neste planlagte tid mens bremsen er på (en reell sveiptid kan ikke fremprovoseres uten å endre klokkeslett-variablene `JARVIS_*_HOUR`). Etterpå skal selvdiagnosen (`scheduled_jobs`) og kontrollsentrenes jobbvisning vise jobben som hoppet over av nødbremsen (ikke som «fullført» og ikke som feil), og raden i `scheduler_state` skal ha `last_error = 'skipped_kill_switch'`.

## 7. Kjente hull og tvil (DEFERRED / PARTIAL / TVIL)

| Hull | Status | Merknad |
|---|---|---|
| `apps/api/src/worker-main.ts` (worker-containeren: drain-løkke hvert 2. sekund, vakthund, kostnadsvarsler) | **DEFERRED** (`SECFIX4b`) | utenfor denne pakken (api-rutene og api-prosessens kjøringer). Worker-containeren er STANDARD-dreneren av oppgavekøen (D-433) og er IKKE bremset: den tømmer køen hvert 2. sekund uten bremse. Verktøykall nektes av Policy Gateway, men modellkall og sandkassearbeid for allerede køede oppgaver er IKKE verifisert stoppet |
| hva nødstoppen i worker-containeren (`costExplosionCheck`, slår den durable bryteren på) faktisk stanser | **NOT VERIFIED** | ikke undersøkt ende til ende; antas ikke. Hører til `SECFIX4b` |
| volum fra avvisninger | **DEFERRED** (`SECFIX4b`/hygienepakken) | hver avvist `effect`-forespørsel gir én logglinje og én revisjonsrad (`audit_events`); mengden er begrenset av enhets-/IP-grensene, ikke av bremsen, og avvisningene har ingen egen demping |
| selvmodifikasjonens beskyttede stier | **DEFERRED** | `config/security/` (registeret) og `apps/api/src/kill-switch-brake.ts` står ikke i listen over stier selvmodifikasjon aldri kan røre (E3-listen: `protected_paths` i `config/evolution/constitution.v1.json`) ennå. Utvides i en egen liten pakke FØR konstitusjonen signeres; eieren skal ikke signere før det er gjort. Konstitusjonen er et usignert utkast og er ikke rørt her |
| `/chat` og `telegram-command-poller`: selve modellkallet | **PARTIAL** | alle VERKTØYKALL går gjennom gatewayen og nektes; modellkallet i samtalen er IKKE bremset, med vilje (eieren må kunne snakke med Jarvis for å slå bremsen av) |
| `chat-job-delivery-sweep`: Telegram-varselet | **PARTIAL** | varselet går via gatewayen og nektes med bremsen på; leveringen er merket som utført før varselet sendes, så et nektet varsel går tapt (meldingen i samtalen er lagret) |
| lesefristen på bremsen (3 sekunder) | merknad; å avgrense ventetiden på revisjonsskrivingen i avslaget er **DEFERRED** (`SECFIX4b`/hygienepakken) | en lesing av den durable bryteren som tar over 3 sekunder (en overbelastet eller hengende database) regnes som ulesbar: `effect`-ruter får 503 `kill_switch_unreadable` og effekt-jobber hoppes over. Avslaget kommer etter fristen når poolen har ledige tilkoblinger; når alle poolens tilkoblinger er opptatt av ventende lesinger kan det i stedet komme først når databasens tilkoblingsfrist utløper (standard 30 s i produksjon; en konfigurasjon uten grense gir ingen grense), og revisjonsraden for avslaget kan utebli; fail closed gjelder uansett (ingen bivirkning, 503). Årsaken er at avslaget venter på revisjonsskrivingen (best-effort), som bruker en tilkobling fra samme pool; den ventetiden er ikke avgrenset her. En planlagt kjøring venter høyst fristen på lesingen. Fristen kan ikke endres med en miljøvariabel |
| retensjonsjobbene (`stop`) kjører under bremsen | bevisst valg | sletting av utløpte data er ikke en utadrettet effekt; eieren kan beslutte annet per jobb (§4) |
| en hoppet daglig sveip tas ikke igjen | bevisst valg, synlig | dagen står som hoppet over (markør + `completed_at`) og vises som advarsel i selvdiagnosen og kontrollsentrene, ikke som fullført; neste planlagte dag kjører som vanlig. Om en hoppet dag mister data avhenger av leverandørens oppslagsvindu og er **NOT VERIFIED** |
| markøren for en hoppet daglig sveip skiller ikke «bremsen er PÅ» fra «bremsen kunne ikke leses» | **DEFERRED** (`SECFIX4b`/hygienepakken) | begge bokføres som en hoppet dag uten nytt forsøk (`skipped_kill_switch`), også når bremsen aldri var på, men ikke kunne leses i tide; merkelappen kan villede. Oppførselen er uendret fra før markøren fantes. Fiksen (daglige jobber kaster ved ulesbar og får nytt forsøk, eller en egen markør for ulesbar) er ikke gjort her |
| en jobb som kan hoppes over i vedlikeholdsplanens dekningsliste (EV-19) | **DEFERRED** (latent, ingen virkning i dag) | `MAINTENANCE_COVERAGE` (`apps/api/src/evolution-source.ts`) leser `completed_at` uten å skille en hoppet dag fra en kjørt dag (§4). I dag står kun `guarded`-jobber der (`connector-health-sweep`, `daily-brief`), og de hoppes aldri over av bremsen. En jobb som kan hoppes over (en daglig `effect`-jobb) skal ikke tas inn i listen før den vurderes mot markøren; å la vedlikeholdsplanen lese markøren er ikke gjort her |
| webhook-utløste leverandørhentinger (`inbound`) | **PARTIAL** | selve mottaket er passivt og endres aldri; en henting som en webhook måtte utløse er ikke kartlagt i denne pakken |
| `evolution-radar-sweep` og `memory-reembed-boot-kick` | **PARTIAL (bevis)** | `underBrake` er koblet og låst av vakttest + enhetstest; flyttesten viser hopp-loggen for de syv daglige jobbene, `executive-drain` og svar-sveipet (`comms-reply-sweep`, også at den slipper til igjen når bremsen er av), ikke for disse to (radaren krever konfigurerte kilder, oppstartskicket en ikke-lokal embedding-modell) |
| vakten (`secfix4-register-guard`) er en naiv kildeskanning | **PARTIAL** | den fanger en uaktsom endring, ikke en bevisst omgåelse: registeret og vakten er en CI-port, ikke et bevis. Hva skanningen dekker og ikke ser står i §5 |
| innrullering av ny enhet (`exempt`) | **TVIL, eierens beslutning** | den utvider hvilke enheter som kan få en sesjon, men en eier som har mistet enheten må kunne komme inn igjen mens bremsen er på; står som `exempt` med `why` til eieren har bestemt |
| `/recovery/*` i klasse `exempt` | **TVIL, eierens beslutning** | strengeste regel («tvil er `effect`») ville avvise dem; da kan eieren utestenges mens bremsen er på. Står som `exempt` med `why` til eieren har bestemt |
| `kill_switch`-feltet i flater | **NOT_BUILT** | ingen flate (nettleser/app) leser feltet og krever typet bekreftelse ennå |
| en autentisert ikke-eier | merknad | mens bremsen er på får en autentisert ikke-eier 503 `effect_blocked` på en `effect`-rute i stedet for 403 `owner_required` (bremsen leses etter autentisering, før eierportene). En ikke-eier får aldri `kill_switch`-markøren på en `config`-rute (ikke heller i et 403-svar); markøren er kun for eieren |
| eierens egne feilsvar på en `config`-rute bærer markøren | bevisst avveining | `kill_switch`-markøren legges på alle objektsvar fra en `config`-rute til eieren mens bremsen er på, også et feilsvar (for eksempel 403 `step_up_required` fra en sesjon uten steg-opp). Det er et hint til eierens egen flate, ikke en feilkode og ikke en del av feilens betydning; en annen enn eieren får aldri markøren (se raden «en autentisert ikke-eier») |
| taksonomien | merknad | registeret bruker 7 klasser; briefen bad om 3 (`effect`/`config`/`stop`). De fire ekstra (`read`, `guarded`, `inbound`, `exempt`) hindrer at ruter som allerede er dekket nedstrøms blir dobbelhåndtert, og er eierens å godkjenne |

## 8. Tilbakerulling

Ingen flagg (bevisst: en bremse som kan slås av med en miljøvariabel er ikke en bremse). Tilbakerulling = revertér pakkens commits; registerfilen leses kun av `apps/api/src/kill-switch-brake.ts`.
Operativt: `config/` MÅ være med i api-imaget (`COPY config ./config` i `infra/local/api.Dockerfile`); mangler `config/security/kill-switch-routes.json`, stopper api-prosessen ved oppstart med `kill_switch_register_invalid` (fail closed, aldri midt i en forespørsel).
Et ønske om at en hoppet daglig sveip skal tas igjen etter frigjøring er en separat endring (forslag i rapporten).

## 9. Tester og kommandoer (databasetester kun som OS-brukeren `postgres`, maks 2 arbeidere)

| Test | Hva den viser | Kommando (fra repo-roten) |
|---|---|---|
| `apps/api/test/secfix4-register-guard.test.ts` | hver skrive-rute/jobb i kilden står i registeret; hver `effect`-jobb har `underBrake`; `main.ts` og `comms-wiring.ts` kobler bryteren; `main.ts` starter api-prosessens drenering via `executiveDrainTick(killSwitch, ...)` og gir revisjonen samme `killSwitch` og `pool` (`emergencyBrake`) | `pnpm exec vitest run apps/api/test/secfix4-register-guard.test.ts` |
| `apps/api/test/secfix4-brake-unit.test.ts` | parser (også `effect`/`exempt` uten begrunnelse og en `effect`-jobb uten `gate: "underBrake"`), beslutningstabell, fail closed, markør (kun til eieren, kun på rene objekter), `underBrake`; avvisningsloggen `effect_route_refused_kill_switch` fra den ekte `routeBrake`; api-prosessens dreneringstikk (`executiveDrainTick`): dempet logg (én linje i vinduet), tar igjen med en gang bremsen er av, en feil i dreneringen går til feilbehandleren og blir aldri en ubehandlet avvisning | samme mønster |
| `apps/api/test/secfix4-brake-deadline.test.ts` | fristen på lesingen: en lesing som aldri svarer gir `unreadable` (503 / hoppet kjøring) etter fristen; raske svar er uendret; et sent svar endrer ingenting; ingen hengende tidtaker; ugyldig frist faller tilbake til 3 sekunder | samme mønster |
| `modules/tool-gateway/test/secfix4-scheduler-skip.test.ts` | en daglig kjøring som returnerer `{ skipped: "kill_switch" }` avsluttes med markøren (fake pool); kun det nøyaktige utfallet gir markør; feil og vanlig kjøring er uendret | samme mønster |
| `modules/tool-gateway/test/secfix4-scheduler-skip-db.test.ts` | ekte Postgres: hoppet dag har `completed_at` + markør og kalles ikke på nytt; en kjørt dag uten tidligere feil har tom `last_error`; helse-leseren viser `skipped` og aldri feil | samme mønster (DB) |
| `apps/api/test/secfix4-scheduler-skip-readers.test.ts` | selvdiagnosen (`scheduled_jobs`) viser hoppede jobber som DEGRADED uten å kalle det en feil | samme mønster |
| `apps/api/test/secfix4-scheduler-skip-control-center.test.ts` | kontrollsentrenes jobbvisning (ekte Postgres): hoppet dag er advarsel, «sist fullført» er den siste vanlige fullføringen, markøren er ikke en feil | samme mønster (DB) |
| `modules/incidents/test/secfix4-scheduler-skip-producer.test.ts` | en hoppet dag løser aldri en åpen hendelse om en jobb som ga opp | samme mønster |
| `apps/api/test/secfix4-effect-routes.test.ts` | per `effect`-rute: bremsen PÅ/ulesbar/manglende kobling gir 503 uten bivirkning (også med query-streng på stien, uten en ubehandlet feil i loggen); bremsen AV gir uendret svar; lesing per forespørsel; markøren kun til eieren (ikke-eier og drift uten eier-port får ingen); `stop`/`config`/`read`-ruter med query-streng blir ikke avvist; en tom enhetskvote gir 429 før bremsen leses; revisjonen (`tool.denied`/DENY) skrives når en pool er koblet inn, og uten pool avvises uten rad og uten feil | samme mønster |
| `apps/api/test/secfix4-vision-capture-db.test.ts` | ekte Postgres og ekte `KillSwitch`: ingen rad i `vision_capture_requests` med bremsen på | samme mønster (DB) |
| `apps/api/test/secfix4-family-brake-db.test.ts` | ekte Postgres, ekte `FamilyService` og ekte `KillSwitch`: de seks familieutvidende rutene skriver ingen rad med bremsen på; tilbaketrekking og lesing virker | samme mønster (DB) |
| `apps/api/test/secfix4-multiplexed-brake.test.ts` | de to rutene med flere handlinger på én sti: bare `link`/`provision` avvises; `preview`/`revoke`/`list` virker; fail closed uten kobling eller ved lesefeil; eierens egne feilsvar (403 `step_up_required` fra en `active`-sesjon) bærer markøren, en annen enn eieren får den aldri (§7) | samme mønster |
| `apps/api/test/secfix4-registry-path-forms.test.ts` | registeroppslaget bruker samme normaliserte sti som rutingen: en `stop`-rute utestenges ikke av ikke-kanoniske stiformer (punktsegment, dobbel skråstrek med vert, absolutt form, spørrestreng, oppadgående segment), den utfører handlingen med bremsen PÅ og ULESBAR uten å lese bremsen, og en `effect`-rute slipper ikke gjennom de samme formene (503, ingen bivirkning). Ingen database | samme mønster |
| `apps/api/test/secfix4-reply-sweep-brake.test.ts` | svar-sveipet lager ingen oppfølging med bremsen på | samme mønster |
| `apps/api/test/secfix4-flow-composition.test.ts` | den EKTE `main.ts` som prosess: eieren slår bremsen på via den ekte ruten; opptak avvises; api-prosessens drenering hopper over (én dempet logglinje); daglige effektjobber, `executive-drain` og svar-sveipet hopper over med logg, og de daglige dagene bokføres som hoppet over (`skipped_kill_switch`); svar-sveipet lager INGEN oppfølging med bremsen på og lager den etter at bremsen er slått av (viser koblingen `killSwitch` fra `main.ts` til kommunikasjonsmodulen); frigjøring tar igjen. Svar-sveipets 30-minuttersintervall settes ned til noen sekunder av en TEST-forhåndslasting (`apps/api/test/support/sfx4-fast-reply-sweep.ts`, kun i testprosessen; produksjonskoden har ingen slik bryter) | samme mønster (DB, tar ca. 2-3 minutter) |
| `apps/api/test/secfix4-brake-log-redaction.test.ts` | de to loggstedene i bremsen går via `redactForLog` (MC8b-loggvakten). Revisjonsfeil-loggen i `kill-switch-brake.ts` (atferd): en tilkoblingsfeil med hemmelighetslignende tekst logges som én linje med fast form, redigert FØR kuttet og kuttet til 80 tegn; en databasefeil midt i skrivingen redigeres likt; en kastet verdi som ikke er en `Error` gir konstanten `unknown`; ingen linje når revisjonen lykkes eller uten pool eller identitet; avslaget er uendret. Oppstartskallet i `main.ts` (kildelås, ikke atferd): én logglinje, `redactForLog(err, 200)` importert fra `@jarvis/core`, i den ytre `catch`-grenen til `underBrake` | samme mønster |
| `apps/api/test/secfix4-runbook-sync.test.ts` | denne siden og registeret er enige om hver rute og jobb | samme mønster |
