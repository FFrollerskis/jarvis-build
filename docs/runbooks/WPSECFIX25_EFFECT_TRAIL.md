# WP-SECFIX25: sporet går foran effekten (verktøy-gatewayen)

Status: **WIRED**. Gjelder fra utrulling; ingen nye flagg, migrasjon **319**, ingen nye avhengigheter. Ikke kjørt mot en ekte leverandør eller på NAS-en (se «NOT VERIFIED»).

## 1. Hva er bygget

* **Sporet foran effekten.** Hver skrivende verktøyhandling (klasse B, C og D) reserverer en rad i `tool_executions` (status `reserved`) **før** leverandørkallet, med eller uten kallers idempotensnøkkel. Uten nøkkel får raden en generert `keyless:<uuid>`. Kan raden ikke skrives, kalles leverandøren aldri. Lesinger (klasse A) har ingen rad.
* **Hvem og hvor.** Raden har `actor_person_id`, `actor_session_id`, `actor_kind`, `task_id` og `trace_id`, stemplet av databasen ved reservasjonen og ved re-arm. Appen har ikke oppdateringsrett på kolonnene.
* **Ubekreftet, ikke «nektet».** Lar etterføringen seg ikke skrive etter leverandørkallet, svarer gatewayen `postcondition_unverified:ledger_finalize_failed` og raden blir stående. HTTP-rutene for skrivinger svarer da **409** `{ "error": "outcome_unconfirmed", "reason": ..., "request_id": ... }` (kostnadsvedlikehold, eierkontroller/credentials, minneforslag, eksekutivmutasjoner, styring, kommunikasjon, opprettelse av betalingsintensjon). Et nøstet kall med samme feil gir `tool_failed:outcome_unknown:nested_call` utover. Lesinger er uendret (403).
  Eierflaten (`/owner`) viser dette som «Utfall ukjent» og låser handlingen til den er kontrollert; kontrollsiden (`/control`) viser «Utfall ukjent», aldri «Ikke utført». Bekreftelseskortene (chat og dashbord) sier at handlingen kan være utført,
  aldri «stoppet»/«feilet». Dashbordets øvrige skjemaer viser fortsatt «Feil: …» med grunnen.
* **En lik skriving utføres ikke på nytt** når forrige forsøk ikke har ført utfall (`reserved` eller `unknown_outcome`): svaret er `execution_in_flight_or_outcome_unknown`. «Lik» = samme verktøy, handling, tenant, person og parametre (uten definisjonens `digest_exclude_parameters`). Er handlingen ikke idempotent hos leverandøren **og** `JARVIS_TOOL_LEDGER_RECONCILE=on`, blokkerer også et ført, ubekreftet utfall (`unverified`/`needs_resolution`). Sikkerhetsbrytere (nødbryter, frys, pause, tilbakekall) blokkeres aldri, og heller ikke en idempotent handling der domenet har sin egen nøkkel blant parametrene (`idempotency_key`, finans og salgsløpet): der gir domenet høyst én effekt per nøkkel. Avtrykket (SHA-256) slettes fra raden så snart den ikke lenger blokkerer.
* `POST /runrate/maintenance` lager ikke lenger en ny, tilfeldig nøkkel per forespørsel (det ville omgått vernet).

## 2. Flagg

Ingen nye. `JARVIS_TOOL_LEDGER_RECONCILE` (eksisterende, standard av) bestemmer om eierens avklaringsrute finnes og om et ført, ubekreftet utfall blokkerer en lik skriving uten nøkkel.

## 3. Eierhandlinger (NAS)

1. Vanlig utrulling kjører migrasjon 319 (nye kolonner, en delvis unik indeks og to triggere på `tool_executions`).
2. **Anbefalt:** sett `JARVIS_TOOL_LEDGER_RECONCILE=on`. Uten den står en rad fra en feilet etterføring (eller en prosess som døde midt i et kall) som `reserved`, og en lik skriving uten nøkkel avvises til flagget slås på og raden avgjøres.
3. Avklare en blokkert handling: se hos leverandøren om den skjedde, åpne køen (`/tool-ledger/queue`), velg «utført» eller «ikke utført» (`/tool-ledger/resolve`, klasse C/D krever signert enhetsøkt; en `reserved`-rad kan først avgjøres når den er eldre enn gulvet). Et API-kall som bevisst skal gjøre handlingen på nytt, kan sende en ny `idempotency_key`.

## 4. Drift

* Feil i etterføringen logges som `tool_ledger_finalize_failed` (kun feilkode). Et avvist gjentak revideres som `tool.execution_in_flight`.
* Åpne rader: `status IN ('reserved','unknown_outcome','unverified','needs_resolution')`. Ferdige rader slettes av den vanlige oppbevaringssveipen.
* Målinger som teller `tool_executions` (SLO, selvmodell) teller nå også skrivinger uten nøkkel.

## 5. Kjente grenser

* Atferdsendring: to **samtidige** like skrivinger uten nøkkel gir nå én utførelse; den andre avvises mens den første pågår (før: begge ble utført). Etter et ført utfall kan samme skriving kjøres igjen som før.
* Kallere som lager en ny nøkkel per kall (f.eks. utgående meldingsdeler) har et nytt spor hver gang og berøres ikke av gjentaksvernet.
* Et gjentak avvises med 403 `tool_denied` og grunnen `execution_in_flight_or_outcome_unknown` (samme svar som for nøklede gjentak); det første svaret er 409.
* Parametre med skiftende verdier som ikke er oppført i `digest_exclude_parameters` gir et nytt avtrykk.

## 6. NOT VERIFIED

NAS-utrulling og migrasjon på produksjonsdata (indeksbygging låser skriving til `tool_executions` et øyeblikk), ekte leverandører, ytelse under last (én ekstra rad per skriving uten nøkkel).

## 7. Rollback

Rull tilbake koden. Kolonner, indeks og triggere kan bli stående: eldre kode ignorerer dem, og rader med `keyless:`-nøkkel er vanlige ledger-rader.
