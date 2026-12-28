# WP-SECFIX25: sporet går foran effekten (verktøy-gatewayen)

Status: **WIRED**. Gjelder fra utrulling; ingen nye flagg, migrasjon **319**, ingen nye avhengigheter. Ikke kjørt mot en ekte leverandør eller på NAS-en (se «NOT VERIFIED»).

> **Endret av [WP-SECFIX32](WPSECFIX32_UKJENT_UTFALL.md):** en skriving der en gjentakelse gir en ny effekt sperres til eieren har avklart den, uansett flagg og alder. Køen (`/tool-ledger/queue|resolve`) er alltid montert. Det som står under om sperre uten flagget og vinduet gjelder nå bare handlinger der en gjentakelse er trygg.

## 1. Hva er bygget

* **Sporet foran effekten.** Hver skrivende verktøyhandling (klasse B, C og D) reserverer en rad i `tool_executions` (status `reserved`) **før** leverandørkallet, med eller uten kallers idempotensnøkkel. Uten nøkkel får raden en generert `keyless:<uuid>`. Kan raden ikke skrives, kalles leverandøren aldri. Lesinger (klasse A) har ingen rad.
* **Hvem og hvor.** Raden har `actor_person_id`, `actor_session_id`, `actor_kind`, `task_id` og `trace_id`, stemplet av databasen ved reservasjonen og ved re-arm. Appen har ikke oppdateringsrett på kolonnene.
* **Ubekreftet, ikke «nektet».** Lar etterføringen seg ikke skrive etter et leverandørkall som lyktes eller fikk tidsavbrudd, svarer gatewayen `postcondition_unverified:ledger_finalize_failed` og raden blir stående (en vanlig leverandørfeil beholder `tool_failed:`). Følgende skriveruter svarer da **409** `{ "error": "outcome_unconfirmed", "reason": ..., "request_id": ... }`: kostnadsvedlikehold, eierkontroller/credentials, minneforslag, eksekutivmutasjoner, styring, kommunikasjon, eksperimentregisteret (`/growth/experiments`) og opprettelse av betalingsintensjon. Det samme gjelder et avvist gjentak (`execution_in_flight_or_outcome_unknown`): den forrige kan være utført. Et nøstet kall med et slikt utfall gir `tool_failed:outcome_unknown:nested_call` utover. Lesinger er uendret (403).
  Eierflaten (`/owner`) viser dette som «Utfall ukjent» og låser handlingen til den er kontrollert (i dag har flaten bare situasjonssignal-handlingene, som går utenom gatewayen, så dette gjelder først når en gateway-handling kobles til den); kontrollsiden (`/control`) viser «Utfall ukjent», aldri «Ikke utført». Bekreftelseskortene (chat og dashbord) sier at handlingen kan være utført, aldri «stoppet»/«feilet» (et ført tidsavbrudd er et annet utfall, se §5). Dashbordets øvrige skriveskjemaer viser «Utfall ukjent» med grunnen.
* **En lik skriving uten egen nøkkel utføres ikke på nytt** mens forrige forsøk mangler et ført utfall (`reserved` eller `unknown_outcome`; uten avstemmingen bare innenfor vinduet, se under): svaret er `execution_in_flight_or_outcome_unknown`. «Lik» = samme verktøy, handling, tenant, person og parametre (uten definisjonens `digest_exclude_parameters`). Et ført, ubekreftet utfall (`unverified`/`needs_resolution`, f.eks. et tidsavbrudd) sperrer bare når handlingen ikke er idempotent hos leverandøren **og** `JARVIS_TOOL_LEDGER_RECONCILE` var `on` da raden ble reservert. Avtrykket (SHA-256) slettes fra raden når den får en status som ikke sperrer; en rad uten ført utfall beholder det (uten flagget til samme skriving kommer igjen etter vinduet).
* **Uten avtrykk, altså aldri sperret av dette vernet:**
  * sikkerhetsbrytere (nødbryter, frys, pause, tilbakekall, opphevelse og gjenoppretting);
  * idempotente handlinger der domenet har sin egen nøkkel blant parametrene (`idempotency_key`, finans og salgsløpet): et gjentak går til domenet, som gir høyst én effekt per nøkkel;
  * skrivinger av hemmeligheter (idempotente handlinger med `digest_exclude_parameters`: `owner_controls.set_connector_credential`, `vercel.upsert_env`): en ny verdi er ikke samme handling.
* **Uten avstemmingen (standard) er sperren aldri varig.** Da sperrer bare rader uten ført utfall: et tidsavbrudd som er ført i sporet er et ubekreftet utfall og sperrer derfor ikke i det hele tatt. En rad uten ført utfall slippes når den er eldre enn **definisjonens vindu**: maks(10, ⌈2 × `timeout_ms` / 60 000⌉ + 1) minutter, fordi kallet og tilbakelesingen hver kan bruke hele fristen. Gulvet er 10 minutter (`KEYLESS_BLOCK_WINDOW_FLOOR_MINUTES`, samme som for avklaring av en `reserved`-rad); vacuum får 11, og hjem-/bilhandlinger med høyeste ventetid 12 og 13. Raden beholder statusen sin (`reserved`/`unknown_outcome`, aldri oppdiktet «utført» eller «mislykket»), neste like skriving utføres, og slippet revideres (`tool.keyless_block_released`). Rader merket med ubekreftet utfall mens flagget var på, slippes etter samme vindu. Databasen lar appen bare nullstille avtrykket på rader eldre enn gulvet, aldri sette eller endre det; vinduet utover gulvet håndheves av gatewayen.
* `POST /runrate/maintenance` lager ikke lenger en ny, tilfeldig nøkkel per forespørsel (det ville omgått vernet).

## 2. Flagg

Ingen nye. `JARVIS_TOOL_LEDGER_RECONCILE` (eksisterende, standard av) bestemmer om eierens avklaringsrute finnes, om et ført, ubekreftet utfall sperrer en lik ikke-idempotent skriving uten nøkkel, og om en sperre slippes av seg selv etter vinduet (av) eller først når eieren avgjør raden (på).

## 3. Eierhandlinger (NAS)

1. Vanlig utrulling kjører migrasjon 319 (nye kolonner, en delvis unik indeks, fire triggere og oppdateringsrett på kun avtrykkskolonnen).
2. **Anbefalt:** sett `JARVIS_TOOL_LEDGER_RECONCILE=on`. Da sperrer en rad uten ført utfall en lik skriving uten egen nøkkel til du har avgjort den. Det gjelder ikke alt: et ført, ubekreftet utfall (f.eks. et tidsavbrudd) sperrer bare handlinger som ikke er idempotente hos leverandøren (styrings-, eksekutiv-, eierkontroll- og minnehandlingene er idempotente og kan kjøres igjen), og handlingene uten avtrykk (§1) sperres aldri. Uten flagget er det ingen kø: en skriving uten ført utfall kan kjøres igjen etter vinduet, og etter et ført, ubekreftet utfall straks. Se derfor alltid hos leverandøren før du gjentar en handling med ukjent utfall.
3. Avklare en blokkert handling (flagget på): se hos leverandøren om den skjedde, åpne køen (`/tool-ledger/queue`), velg «utført» eller «ikke utført» (`/tool-ledger/resolve`, klasse C/D krever signert enhetsøkt; en `reserved`-rad kan først avgjøres når den er eldre enn 10 minutter). Med lang frist kan kallet fortsatt pågå da: vent til definisjonens vindu (§1) er ute.
   * Noen ruter tar imot en egen `idempotency_key`: `/comms/action` (påkrevd for de journalførte utgående handlingene, samtalene og enkelte kontakt-, møte- og avmeldingshandlinger, ellers valgfri) og `/growth/experiments` (valgfri); `/growth/mutate`, `/infra/cloud/mutate`, `/infra/execution/mutate`, `/infra/recovery/attempt` og `/personal/actions/mutate` krever den. Et kall med egen nøkkel får ikke avtrykk: samme nøkkel kjører ikke igjen en rad som er uavklart, men en NY nøkkel utfører på nytt selv om forrige utfall er ukjent.
   * **DEFERRED (UI1b):** køen viser verktøy, handling, status og alder, men ikke mål eller parametre, så to like handlinger skilles bare på tidspunktet.

## 4. Drift

* Feil i etterføringen logges som `tool_ledger_finalize_failed` (verktøy, handling og en kort, sensurert feiltekst). Et avvist gjentak revideres som `tool.execution_in_flight` (mot en rad uten ført utfall) eller `tool.postcondition_unverified` (mot et ført, ubekreftet utfall), et sluppet avtrykk som `tool.keyless_block_released`.
* Åpne rader: `status IN ('reserved','unknown_outcome','unverified','needs_resolution')`. Ferdige rader slettes av den vanlige oppbevaringssveipen.
* Målinger som teller `tool_executions` (SLO, selvmodell) teller nå også skrivinger uten nøkkel.

## 5. Kjente grenser

* Atferdsendring: to **samtidige** like skrivinger uten nøkkel gir nå én utførelse; den andre avvises mens den første pågår (før: begge ble utført). Det gjelder ikke handlingene uten avtrykk (§1). Etter et ført `succeeded` eller `failed` kan samme skriving kjøres igjen som før.
* Kallere med egne nøkler får et nytt spor for hver ny nøkkel og berøres ikke av gjentaksvernet: utgående meldingsdeler, samtalens verktøykall (nøkkel per oppgave, ellers per tidsvindu) og bekreftelser (`confirmation:<id>`). En ny nøkkel utfører på nytt selv om forrige utfall er ukjent, også med flagget på (samme som på main).
* Et gjentak mens sperren står, avvises. Mot en rad uten ført utfall svarer skriverutene 409 `outcome_unconfirmed` (også ved nøklet gjentak). Mot et ført, ubekreftet utfall (samme nøkkel, eller merket rad med flagget på) svarer gatewayen den lagrede grunnen, ikke 409-koden.
* Uten avstemmingsflagget utføres en lik skriving på nytt etter vinduet selv om forrige utfall er ukjent, og straks etter et ført, ubekreftet utfall som tidsavbrudd (bevisst: eieren har ingen annen vei ut). Sikkerheten mot dobbel effekt er da eierens kontroll hos leverandøren.
* **DEFERRED:** et tidsavbrudd på en eierskriving (`tool_failed:tool_timeout`), og et ukjent utfall fra en 5xx- eller transportfeil på en ikke-idempotent klasse C/D-skriving (`tool_failed:outcome_unknown:...`), svarer fortsatt som et avslag (403 `tool_denied` på skriverutene i §1, 200 med `ok: false` på `/growth/experiments`): eierflaten og kontrollsiden viser «Ikke utført», og bekreftelseskortene «stoppet» (chat) / «feilet» (dashbord), selv om handlingen kan være utført. Et nytt forsøk uten egen nøkkel utfører den igjen (unntatt ikke-idempotente handlinger med flagget på). Finnes også på main.
* Parametre med skiftende verdier som ikke er oppført i `digest_exclude_parameters` gir et nytt avtrykk.

## 6. NOT VERIFIED

NAS-utrulling og migrasjon på produksjonsdata (indeksbygging låser skriving til `tool_executions` et øyeblikk), ekte leverandører, ytelse under last (én ekstra rad per skriving uten nøkkel).

## 7. Rollback

Rull tilbake koden. Kolonner, indeks og triggere kan bli stående: eldre kode ignorerer dem, og rader med `keyless:`-nøkkel er vanlige ledger-rader.
