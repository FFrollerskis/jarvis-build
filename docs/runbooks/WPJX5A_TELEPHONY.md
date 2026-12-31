# WP-JX5a: telefonikjernen mot FALSK leverandør (HF5 JX-5 del a)

**Status: BYGGET OG KOBLET (`WIRED`), `DORMANT`, `NOT VERIFIED` på eierens NAS/host.** Testet mot embedded Postgres og den falske leverandøren. Ingen ekte telefonsamtale kan ringes eller besvares: det finnes ingen ekte leverandøradapter, og den falske nektes i produksjon (`JARVIS_ENV=prod`).

## 1. Hva som er bygget

| Del | Innhold | Status |
|---|---|---|
| Pakke | `modules/telephony` (`@jarvis/telephony`): samtaletilstand, hendelseslogg, inngang, utgående kø, eierhandlinger, verktøy, sveip, leverandørport | `WIRED` |
| Migrasjon | `modules/core/src/db/migrations/223_telephony_call_sessions.sql`: `telephony_numbers`, `telephony_call_sessions`, `telephony_call_session_events` (RLS med tenant- og romgrense, lukket tilstandsmaskin i database-CHECK og utløser, append-only historikk, sletting kun i oppbevarings- eller sletteforløp) | `WIRED` |
| Inngang | `POST /webhooks/telephony/events`: signaturverifisert (HMAC-SHA256 over tidsstempel og råinnhold, 300 s toleranse, `x-telephony-timestamp` og `x-telephony-signature`), idempotent per hendelses-id, hard størrelsesgrense og lesefrist på kroppen (15 s), streng per-IP-grense | `WIRED` (kun med valgt leverandør) |
| Eierflate | `POST /telephony/action` (grant, kun eier, step-up for alt unntatt lesing) og verktøyene `telephony.*` i ToolGateway (kun eier, aldri en modellflate). Gatewayen krever selv step-up for `place_call`, `cancel_call` og `close_call` (de sletter eller ringer et nummer); for `configure_number`, `revoke_number`, `enqueue_call` og `correct_caller_match` er det ruten som krever det | `WIRED` |
| Utgående kø | innleggelse og utsendelse (to faser: `queued`, så `dialing` committes FØR leverandøren kalles); utsendelse er eierens eksplisitte `place_call` (klasse D) | `WIRED` (kun når `comms`-ringing er på) |
| Sveip | `telephony-sweep`: utløper kø og tilbakeringinger, avgjør avbrutte utsendelser fra journalen, sletter etter oppbevaringsfrist; ringer aldri | `WIRED` |
| Leverandørport | `TelephonyAdapter` + `FakeTelephonyAdapter` | `FAKE_PROVIDER` |

## 2. Autoritetsmodell (det viktigste)

- **Tenant avgjøres av nummeret som ble RINGT**, aldri av innringeren, innholdet eller en modell. Ukjent eller tilbakekalt nummer: legg på, ingenting lagres.
- **Innringer-ID kan forfalskes.** Identitetsoppslaget gir kun en konfidens (`unknown`, `uncertain`, `matched`, `owner_corrected`) til eieren og gir ALDRI tilgang til data. Svaret er det samme for kjente og ukjente numre.
- **Nødregel (deterministisk, ikke prompt):** norske og engelske nødord, nødnumre og uklare rop (også sammenskrevne ord og de vanlige delte formene) stopper automatisk dialog; samtalen går til menneske eller nødnummer (113 medisinsk, 110 brann, 112 politi). Falske treff er den trygge retningen, men noen få entydig ufarlige sammenhenger er unntatt (en app eller port «reagerer ikke» når ingen annen er nevnt, «brukket» om en nøkkel, «det slår meg at»; se §6). Alle svar unntatt kvittering og avslutning nevner 113, også overføring og kø. Jarvis er aldri en nødtjeneste og sier det aldri. Ved svikt i ruting eller lagring får innringeren likevel nødnumrene (logget `telephony_emergency_not_recorded`).
- **Overflow, overføring og tilbakeringing** er tilstander. Uten overføringsnummer blir det tilbakeringing (ventetid 14 dager). En mislykket overføring svarer med nød- eller tilbakeringingstekst, aldri med tomme instruksjoner.
- **Utgående:** mottaker, avmelding (STOPP), formål og grunnlag, AI-opplysning først, ringevindu, ratetak og hemmelighetsskann er `comms` sine regler gjennom dens offentlige flate, kontrollert før innleggelse OG igjen før utsendelse. Markedsføring uten bestått, datert reservasjons- og samtykkekontroll (høyst 24 t gammel) stoppes; standardporten svarer «ikke verifisert», så markedsføring er i praksis stengt. Jarvis ringer aldri sine egne numre (i noen av eierens tenants). Et tilbakekalt avsendernummer ringer og svarer ikke, heller ikke når tilbakekallingen kommer midt i flyten, og en køet tilbakeringing ringes bare mens den innkommende samtalen fortsatt venter.
- **Ett anrop ringes høyst én gang.** Uavklart utfall blir `unknown` og ringes aldri automatisk på nytt; bare et BEVIST usendt forsøk går tilbake til køen. Eieren avklarer `unknown` med `close_call`; det som ikke er avklart etter 30 dager avslutter sveipet nøytralt (`expired`, `unresolved_expired` - aldri «fullført»/«feilet» uten bevis), og nummer og manus slettes.
- **Nødbremsen** stopper utsendelse (lest før kravet og igjen rett før leverandørkallet), automatisk dialog og overføring (også ved gjentatt innkommende hendelse); inntak, tilbakeringing og nødnumre virker videre. En ulesbar bryter regnes som på. En samtale som allerede pågår legges ikke på av Jarvis (**DEFERRED**).
- **Person, rom, tenant og sesjon** står på hver rad og hendelse. Numre, manus og ytringer havner aldri i logger, hendelser eller feilmeldinger (kun hash, maskert hint og lukkede koder); ytringer lagres aldri. Manus og fullt mottakernummer slettes fra raden når samtalen er avsluttet.

## 3. Flagg og miljø

Flagg (alle gjelder api-prosessen): `JARVIS_TELEPHONY` (kun eksakt `on` slår på; alt annet = AV og byte-identisk atferd), `JARVIS_TELEPHONY_PROVIDER` (tom eller `fake`; annen verdi stopper oppstarten; `fake` nektes i produksjon), `JARVIS_TELEPHONY_RETENTION_DAYS` (1-730, standard 90), `JARVIS_TELEPHONY_WEBHOOK_SECRET` (minst 32 tegn, via hemmelighetsporten; mangler eller er kort: 503 `telephony_not_configured`). Utgående krever i tillegg `JARVIS_COMMS_OUTBOUND=on`, kanalen `phone` og `JARVIS_COMMS_CALLS=on`.

## 4. Forutsetning: step-up-bindingen (WP-S1)

`JARVIS_TELEPHONY` er bundet til `JARVIS_STEPUP_CHANNEL_BINDING=enforce` (registeret `STEPUP_BOUND_FLAG_GROUPS`, gruppen `telephony`): uten `enforce` fjernes flagget før oppstarten leser det, ingen rute og ingen verktøy finnes, og årsaken `stepup_binding_not_enforced` vises i `/infra/status`, Telegram-`/status` og oppstartsloggen. Det gamle forbeholdet om en klient-påstått step-up-kanal er lukket av WP-S1 (`docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md`). Telefonikjernen er likevel `NOT VERIFIED` på NAS.

## 5. Aktivering (eierens steg; NOT VERIFIED)

1. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØRST (og bekreft at enheten din har passkey), deretter `JARVIS_TELEPHONY=on` i NAS-`.env`, og gjenoppta api (`docker compose ... up -d api`).
2. Bekreft i oppstartsloggen: `telephony_enabled` med `status: "NOT_VERIFIED"`, og at `provider` er `null` (ingen ekte leverandør finnes; en `fake` i produksjon stopper oppstarten).
3. Registrer et tjenestenummer: `POST /telephony/action` med `configure_number` (step-up). Kontroller med `list_numbers`.
4. Uten leverandør finnes `POST /webhooks/telephony/events` ikke (404), og `place_call` avvises (preflight: `preflight_invalid:telephony_provider_not_configured`). Det er riktig oppførsel i produksjon til en ekte adapter finnes.
5. Full øvelse med falsk leverandør gjøres KUN på en ikke-produksjonsinstans (`JARVIS_ENV=dev`, `JARVIS_TELEPHONY_PROVIDER=fake`, egen webhook-hemmelighet), med testnumre. Ingen ekte person ringes.
6. Forutsetninger for å RINGE (i rekkefølgen gatewayen kontrollerer dem): (a) flaggene for utgående (§3) og `JARVIS_COMMS_CONTENT_PEPPER` (minst 32 tegn); (b) en autorisert telefonkonto for tjenestenummeret i `comms` (`POST /comms/action`, `authorize_account`, kanal `phone`, `account_ref` = tjenestenummeret i E.164, leverandør `twilio` eller `telnyx`), ellers `credential_ref_unresolved`; leverandørnøkkelen (`JARVIS_TWILIO_AUTH_TOKEN` eller `JARVIS_TELNYX_API_KEY`) må finnes i hemmelighetsporten; (c) en klar klasse D-varsling (Telegram: `JARVIS_TELEGRAM_TOKEN` og `JARVIS_TELEGRAM_CHAT_ID`), ellers `class_d_notifier_not_ready` og ingen ringes; (d) en leverandør (kun `fake`, og bare utenfor produksjon).

## 6. DEFERRED / PARTIAL / NOT_BUILT / BLOCKED_EXTERNAL

| Punkt | Status | Merknad |
|---|---|---|
| Ekte leverandøradapter (JX5c) | `BLOCKED_EXTERNAL` | krever konto, nummer, avtale og betaling; hører til en egen pakke. Signaturformatet her er den falske leverandørens eget og sier INGENTING om en ekte leverandør |
| Automatisk oppringing fra køen | `DEFERRED` | køen sendes kun av eierens `place_call`; en automatisk utsender er et eget valg (kostnad, ringevindu, vakt) |
| Legge på en pågående samtale ved nødbrems | `DEFERRED` | porten har ingen operasjon for det |
| Opptak, transkripsjon, sammendrag, sentiment | `NOT_BUILT` | egen personvernport kreves (L7); ingen fritekst fra samtaler lagres |
| Tale inn/ut (STT/TTS) i samtalen | `NOT_BUILT` | egen pakke mot `SpeechAdapter` |
| Brukergrensesnitt | `NOT_BUILT` | kun rute og verktøy |
| Markedsføring | `DEFERRED` | krever en ekte reservasjonsregister-/samtykkeadapter bak `MarketingBasisPort`; uten den stoppes alt |
| Fler-rom og organisasjoner | `PARTIAL` | kun eierens tenants rutes; andre tenants numre gir «legg på» |
| Statushendelse før `provider_call_id` er lagret | `DEFERRED` (JX5c), `NOT VERIFIED` | en leverandørstatus som kommer mens utsendelsen fortsatt lagres, svares 404 (`telephony_call_unknown`) og går tapt med mindre leverandøren prøver igjen; samtalen blir da `unknown` i sveipet. En ekte adapter må avgjøre dette |
| Eiervarsel ved nødsamtale | `DEFERRED` (JX5b), `NOT VERIFIED` | nødregelen stopper dialogen og viser til nødnummer og menneske, men varsler ikke eieren; samtalen er merket `emergency` i `list_calls` |
| Nødregelens dekning | `PARTIAL`, `NOT VERIFIED` på ekte tale | frasetabell, ikke språkforståelse. Liv og helse går foran: i tvil gir den treff. Kjente falske treff: «jeg trenger hjelp nå», «farlig høy pris», «vold» i historiefag, «telefonen falt i vannet», «det er en skjøt på røret», «når må det være noen i huset?», «jeg er kunde hos dere, appen reagerer ikke», og en ting-setning etter en annen setning («jeg ringer om porten, den reagerer ikke»; «jeg får ikke åpnet, porten reagerer ikke»). Et unntak gjelder bare når tingen er subjektet, ingen annen er nevnt (heller ikke slektning, venn, kollega eller kunde) og ingen er klemt, i klem, under noe eller sitter/henger/står fast, og vurderes på hele ytringen og på hvert ledd for seg (tegnsetting fjernes ellers før ordene leses). Kjøretiden vokser lineært med ytringen. Kjente hull: alt i ett ord og sifre som bokstaver («v1l dø», «jegfårikkepuste»), orddelinger tabellen ikke har, omskrivinger tabellen ikke har («han ligger på gulvet»), og en usett formulering kan fortsatt gli gjennom et unntak. Frasene bør kontrolleres mot ekte samtaler før en ekte adapter tas i bruk (JX5c) |

## 7. Tilbakerulling

Sett `JARVIS_TELEPHONY=off` (eller fjern linjen) og gjenoppta api: ingen rute, ingen verktøy, ingen sveip, ingen skriving. Tabellene blir liggende (additiv migrasjon); innholdet slettes av sveipet mens flagget er på, og av den vanlige sletteflyten (`/owner/memory-data`) uansett flagg.

Med flagget av går verken utløp eller oppbevaringsrydding: køede anrop, ventende tilbakeringinger og uavklarte (`unknown`) anrop beholder da fulle numre. Skal de bort straks, gjør dette FØR flagget slås av (avsluttede sesjoner har aldri fullt nummer eller manus): avbryt køede anrop og tilbakeringinger (`cancel_call`, med step-up) og avklar `unknown` (`close_call`, med step-up; finn dem med `list_calls` og `state: "unknown"`).

## 8. Tester

`modules/telephony/test/wpjx5a-*.test.ts` (tilstandsmaskin, nødregel, database/RLS, inngang, utgående kø, sveip, verktøy) og flyttestene i `apps/api/test/wpjx5a-*.test.ts` (samlet sammensetning med flagget på, og ekte `main.ts`). Databasetester kjøres som OS-brukeren `postgres`.
