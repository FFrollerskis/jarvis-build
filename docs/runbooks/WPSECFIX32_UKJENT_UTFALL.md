# WP-SECFIX32: et tidsavbrudd på en skriving er et ukjent utfall, aldri «ikke utført»

Status: **WIRED**. Gjelder fra utrulling; **ingen migrasjon, ingen nye flagg, ingen nye avhengigheter**. Testet mot embedded Postgres og etterlikninger (se «NOT VERIFIED»).

## 1. Hva er bygget

* **Ukjent skilles fra avvist/feilet.** Et tidsavbrudd, en nullstilt forbindelse, en omdirigering eller en 5xx **etter at skrivingen er sendt** svarer aldri lenger «ikke utført»:
  * gateway: egne grunnkoder (`tool_failed:tool_timeout`, `tool_failed:outcome_unknown:*`, `postcondition_unverified:*`), samlet i `isUnconfirmedOutcomeReason`;
  * API: skriveruter svarer **409** `outcome_unconfirmed`; godkjenning av et bekreftelseskort har feltet `outcome_unconfirmed: true`;
  * chat og tale: «Jeg vet ikke om dette ble gjort - sjekk i tjenesten før du prøver igjen»;
  * revisjon: `tool.failed` har `payload.outcome_unknown: true` (avgjørelsen står fortsatt `DENY`, som før);
  * hovedbok: `unverified` når en gjentakelse ville gitt en ny effekt.
* **Før kallet er det fortsatt «ikke utført»**: policy, preflight, og feil som beviser at ingenting ble sendt (DNS, tilkobling nektet, TLS, usikker adresse).
* **Klasse B er som C og D:** en uavklart skriving gjentas ikke automatisk.
* **Gjentakelse av en skriving med ukjent utfall** utføres ikke når den ville gitt en ny effekt, uansett om avstemmingen er av eller på. Eieren avklarer i køen (§3), og da kan den kjøres igjen. Er en gjentakelse trygg (idempotent handling), kan samme nøkkel kjøres igjen etter brudd eller 5xx.
* **Påstanden «gjentakelse er trygg».** `idempotent_external` styrer fortsatt nøkkelkravet (WP-T1). Det nye feltet `repeat_effect` sier om et likt kall til gir en ny effekt. Merket: `governance` (`create_decision`, `create_scenario`, `create_risk`, `create_goal`, `add_key_result`), `finance_spend` (`create_procurement_item`, `create_recurring_commitment`), `situations.record_feedback`, `run_rate.record_connector_maintenance` (ny effekt hver gang), og `business.create_lead`/`record_activity` (trygt bare med hele kilde-trippelen) og `business.create_followup` (trygt bare med `idempotency_key`). Vakt: `apps/api/test/secfix32-idempotent-claims.test.ts` (en ny opprettelse feller testen til den er vurdert).
* **Ett nøstet kall** med ukjent utfall gjør det ytre utfallet ukjent (f.eks. et supportsvar der e-posten kan være sendt).
* **Køen er alltid montert** (`/tool-ledger/queue`, `/tool-ledger/resolve`), og ferdigstillingen i api og worker er alltid bundet til kallets egen reservasjon. Det endrer standardflaten: uten identitet svarer rutene nå 401 (før 404); rutefixturen i `modules/system` er oppdatert tilsvarende.
* Gjenopprettingskjøringene (hendelser) melder ukjent utfall som ukjent, ikke «feilet»; bakgrunnsjobb-delegeringen svarer «Jeg vet ikke om bakgrunnsjobben ble startet».

## 2. Flagg

Ingen nye. `JARVIS_TOOL_LEDGER_RECONCILE` (standard av) bestemmer nå bare det daglige sveipet og om en sperre uten nøkkel på en handling **der gjentakelse er trygg** slippes av seg selv etter vinduet (av) eller først når eieren avgjør raden (på).

## 3. Eierhandlinger

1. Ingen ved utrulling.
2. **Når en handling har ukjent utfall:** se hos leverandøren om den skjedde. Åpne køen (`/tool-ledger/queue`) og velg «utført» eller «ikke utført» (`/tool-ledger/resolve`; klasse C/D krever signert enhetsøkt; en `reserved`-rad kan avgjøres først når den er eldre enn 10 minutter). Etter «ikke utført» kan du kjøre den igjen.
3. Dashbordet har ingen egen kø-visning (**DEFERRED**); rutene brukes direkte.

## 4. NOT VERIFIED

* Ingen ekte leverandør, ingen NAS-kjøring, ingen reell nettleser- eller talegjennomgang.
* Ikke lasttestet; samtidighet er testet med embedded Postgres i én prosess.
* Full testsuite er ikke kjørt på denne grenen alene; berørte suiter er kjørt.

## 5. Kjente grenser

* Kallere med **egne nye nøkler** (samtalens verktøykall etter at tidsvinduet for nøkkelen er ute, en ny bekreftelse) får et nytt spor og utfører på nytt selv om forrige utfall er ukjent. Det er en ny, uttrykkelig forespørsel.
* Går kvitteringen for en `COMMIT` tapt, svares det forsiktig `ledger_finalize_failed` (kan være ført).
* Morgenoppsummeringen teller et ukjent utfall som «feilet» i tallene; meldingen sendes aldri på nytt.
* Situasjonsmotoren beholder `act_result = 'denied'` med grunnen `act_unconfirmed:...` (en egen verdi krever migrasjon, **DEFERRED**).
* Nøkkelkravet (WP-T1, `JARVIS_TOOL_REQUEST_DIGEST=enforce`) er uendret for de merkede opprettelsene (nøkkel er valgfri).
* Køen viser verktøy, handling, status og alder, ikke mål eller parametre (arvet fra WP-SECFIX25).

## 6. Rollback

Reverter pakkens commits. Ingen data endres av tilbakerullingen. Rader med `unverified`/`unknown_outcome` blir stående (fail-closed); uten denne koden finnes køen bare med `JARVIS_TOOL_LEDGER_RECONCILE=on`.
