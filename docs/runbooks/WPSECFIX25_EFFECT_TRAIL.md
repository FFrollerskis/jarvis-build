# WP-SECFIX25: sporet går foran effekten (verktøy-gatewayen)

Status: **WIRED**. Gjelder fra utrulling; ingen nye flagg, migrasjon **319**, ingen nye avhengigheter. Ikke kjørt mot en ekte leverandør eller på NAS-en (se «NOT VERIFIED»).

## 1. Hva er bygget

* **Sporet foran effekten.** Hver skrivende verktøyhandling (klasse B, C og D) reserverer en rad i `tool_executions` (status `reserved`) **før** leverandørkallet, med eller uten kallers idempotensnøkkel. Uten nøkkel får raden en generert `keyless:<uuid>`. Kan raden ikke skrives, kalles leverandøren aldri. Lesinger (klasse A) har ingen rad.
* **Hvem og hvor.** Raden har `actor_person_id`, `actor_session_id`, `actor_kind`, `task_id` og `trace_id`, stemplet av databasen ved reservasjonen og ved re-arm. Appen har ikke oppdateringsrett på kolonnene.
* **Ubekreftet, ikke «nektet».** Lar etterføringen seg ikke skrive etter leverandørkallet, svarer gatewayen `postcondition_unverified:ledger_finalize_failed` og raden blir stående. HTTP-rutene for skrivinger svarer da **409** `{ "error": "outcome_unconfirmed", "reason": ..., "request_id": ... }` (kostnadsvedlikehold, eierkontroller/credentials, minneforslag, eksekutivmutasjoner, styring, kommunikasjon, eksperimentregisteret (`/growth/experiments`), opprettelse av betalingsintensjon). Det samme gjelder et avvist gjentak (`execution_in_flight_or_outcome_unknown`): den forrige kan være utført. Et nøstet kall med et slikt utfall gir `tool_failed:outcome_unknown:nested_call` utover. Lesinger er uendret (403).
  Eierflaten (`/owner`) viser dette som «Utfall ukjent» og låser handlingen til den er kontrollert; kontrollsiden (`/control`) viser «Utfall ukjent», aldri «Ikke utført». Bekreftelseskortene (chat og dashbord) sier at handlingen kan være utført,
  aldri «stoppet»/«feilet». Dashbordets øvrige skriveskjemaer viser «Utfall ukjent» med grunnen.
* **En lik skriving utføres ikke på nytt** når forrige forsøk ikke har ført utfall (`reserved` eller `unknown_outcome`): svaret er `execution_in_flight_or_outcome_unknown`. «Lik» = samme verktøy, handling, tenant, person og parametre (uten definisjonens `digest_exclude_parameters`). Er handlingen ikke idempotent hos leverandøren **og** `JARVIS_TOOL_LEDGER_RECONCILE=on`, blokkerer også et ført, ubekreftet utfall (`unverified`/`needs_resolution`). Sikkerhetsbrytere (nødbryter, frys, pause, tilbakekall) blokkeres aldri, og heller ikke en idempotent handling der domenet har sin egen nøkkel blant parametrene (`idempotency_key`, finans og salgsløpet): der gir domenet høyst én effekt per nøkkel. **Skrivinger av hemmeligheter** (idempotente handlinger med `digest_exclude_parameters`: `owner_controls.set_connector_credential`, `vercel.upsert_env`) får ikke avtrykk: en ny verdi er ikke samme handling, så bytte av en hemmelighet sperres aldri. Avtrykket (SHA-256) slettes fra raden så snart den ikke lenger blokkerer.
* **Sperren er aldri varig.** Uten avstemmingsflagget (standard) slippes den når raden er eldre enn 10 minutter (`KEYLESS_BLOCK_WINDOW_MINUTES`, samme gulv som for avklaring av en `reserved`-rad; ingen verktøy har så langt tidsavbrudd). Raden beholder statusen sin (`reserved`/`unknown_outcome`, aldri oppdiktet «utført» eller «mislykket»), neste like skriving utføres, og slippet revideres (`tool.keyless_block_released`). Det gjelder også rader merket mens flagget var på. Databasen lar appen bare nullstille avtrykket på rader eldre enn gulvet, aldri sette eller endre det.
* `POST /runrate/maintenance` lager ikke lenger en ny, tilfeldig nøkkel per forespørsel (det ville omgått vernet).

## 2. Flagg

Ingen nye. `JARVIS_TOOL_LEDGER_RECONCILE` (eksisterende, standard av) bestemmer om eierens avklaringsrute finnes, om et ført, ubekreftet utfall blokkerer en lik skriving uten nøkkel, og om sperren slippes av seg selv (av) eller først når eieren avgjør raden (på).

## 3. Eierhandlinger (NAS)

1. Vanlig utrulling kjører migrasjon 319 (nye kolonner, en delvis unik indeks, fire triggere og oppdateringsrett på kun avtrykkskolonnen).
2. **Anbefalt:** sett `JARVIS_TOOL_LEDGER_RECONCILE=on`. Da utføres ingen ukjent skriving på nytt før du har avgjort den. Uten flagget er det ingen kø: en lik skriving kan kjøres igjen etter 10 minutter, så se hos leverandøren før du gjentar en handling som sa «Utfall ukjent».
3. Avklare en blokkert handling (flagget på): se hos leverandøren om den skjedde, åpne køen (`/tool-ledger/queue`), velg «utført» eller «ikke utført» (`/tool-ledger/resolve`, klasse C/D krever signert enhetsøkt; en `reserved`-rad kan først avgjøres når den er eldre enn gulvet). Eierrutene tar ikke imot en egen `idempotency_key`, så veien videre der er å avgjøre raden. **DEFERRED (UI1b):** køen viser verktøy, handling, status og alder, men ikke mål eller parametre, så to like handlinger skilles bare på tidspunktet.

## 4. Drift

* Feil i etterføringen logges som `tool_ledger_finalize_failed` (kun feilkode). Et avvist gjentak revideres som `tool.execution_in_flight`, et sluppet avtrykk som `tool.keyless_block_released`.
* Åpne rader: `status IN ('reserved','unknown_outcome','unverified','needs_resolution')`. Ferdige rader slettes av den vanlige oppbevaringssveipen.
* Målinger som teller `tool_executions` (SLO, selvmodell) teller nå også skrivinger uten nøkkel.

## 5. Kjente grenser

* Atferdsendring: to **samtidige** like skrivinger uten nøkkel gir nå én utførelse; den andre avvises mens den første pågår (før: begge ble utført). Etter et ført utfall kan samme skriving kjøres igjen som før.
* Kallere som lager en ny nøkkel per kall (f.eks. utgående meldingsdeler) har et nytt spor hver gang og berøres ikke av gjentaksvernet.
* Et gjentak mens sperren står, avvises; skriveruter svarer 409 `outcome_unconfirmed` (samme grunn `execution_in_flight_or_outcome_unknown` for nøklede gjentak).
* Uten avstemmingsflagget utføres en lik skriving på nytt etter 10 minutter selv om forrige utfall er ukjent (bevisst: eieren har ingen annen vei ut). Sikkerheten mot dobbel effekt er da eierens kontroll hos leverandøren.
* Parametre med skiftende verdier som ikke er oppført i `digest_exclude_parameters` gir et nytt avtrykk.

## 6. NOT VERIFIED

NAS-utrulling og migrasjon på produksjonsdata (indeksbygging låser skriving til `tool_executions` et øyeblikk), ekte leverandører, ytelse under last (én ekstra rad per skriving uten nøkkel).

## 7. Rollback

Rull tilbake koden. Kolonner, indeks og triggere kan bli stående: eldre kode ignorerer dem, og rader med `keyless:`-nøkkel er vanlige ledger-rader.
