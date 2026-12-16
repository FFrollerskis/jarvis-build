# WP-SECFIX10: gateway-herding (Voice Gateway og Browser Gateway)

Status: DORMANT-fri herding (ingen nye funksjoner; strammer inn eksisterende flater). Alt under er `NOT VERIFIED` på NAS til eieren har kjørt trinnene i §5.
Grunnlag: funn F9-1 (ekko-leddet), F9-2, F9-3, F9-4 i gateway-revisjonen; beslutninger G1 til G5 fra leads ordre (mandat D-497).
Risikoklasse: R-MED. Ingen migrasjon. Voice Gateway forblir egen prosess (CLAUDE.md regel 5); ingen av endringene importerer fra `apps/api`.

## 1. Hva er bygget

| Punkt | Funn | Status | Kode | Test |
|---|---|---|---|---|
| G1 Origin-kontroll på tale-WebSocket | F9-2 | WIRED | `apps/voice-gateway/src/origin-policy.ts`, `verifyClient` i `server.ts` | `test/secfix10-origin.test.ts`, `test/secfix10-main-process.test.ts` |
| G2 `peerKey` stoler ikke blindt på `X-Forwarded-For` | F9-2 | WIRED | `peerKey`/`parseTrustedProxies` i `limits.ts` | `test/secfix10-origin.test.ts`, `test/wpv2-k2-capacity.test.ts` |
| G3 Ekko-vern (Jarvis hører ikke seg selv) | F9-1 | WIRED, PARTIAL (heuristikk) | `apps/voice-gateway/src/echo-guard.ts`, `echo-normalize.ts`, `playback-clock.ts`, `session.ts` (`speakNext`, `finishTurn`, `bargeIn`) | `test/secfix10-echo.test.ts`, `test/secfix10-fix1-echo.test.ts`, `test/secfix10-fix1-echo-red.test.ts`, `test/secfix10-fix2-normalize.test.ts`, `test/secfix10-fix2-control.test.ts`, `test/secfix10-fix2-playback.test.ts`, `test/secfix10-fix2-playback-clock.test.ts`, `test/secfix10-fix2-gaps.test.ts` |
| G4 Browser Gateway tåler en hengende side | F9-3 | WIRED | `apps/browser-gateway/src/browser-engine.ts` (frist, lukking, frigjøring, resirkulering), `server.ts` (`/health`-cache, 504) | `test/secfix10-availability.test.ts`, `test/secfix10-fix1-browser.test.ts`, `test/secfix10-fix2-browser.test.ts` |
| G5 `browser` forblir forbudt på modellflaten | F9-4 | KUN VAKT (ingen ny kode) | kommentar ved `FORBIDDEN_MODEL_TOOL_IDS` i `modules/tool-gateway/src/model-tool-surface.ts` | `modules/tool-gateway/test/secfix10-browser-model-guard.test.ts` |

### G1: Origin-kontroll
Nettleseren setter alltid `Origin` på en WebSocket-oppkobling, og en nettside kan ikke endre den. Uten kontroll kunne en vilkårlig side i eierens nettleser åpne `ws://<gateway>` og bruke lokal STT/TTS (CPU) i en ubevist økt. Regler (`isOriginAllowed`):
- manglende `Origin` tillates (native klienter);
- ugyldig, `null`, ikke http(s), eller med sti/søk/hash/innlogging avvises (også tom header);
- opprinnelse i `JARVIS_VOICE_ALLOWED_ORIGINS` tillates (eksakt skjema + vert + port; ingen jokere);
- «sidens egen opprinnelse» tillates når verten i `Origin` er lik verten i `Host` OG verten er en IP-adresse eller `localhost` (port og skjema kan avvike: siden bor på API-porten, gatewayen på sin egen). Et vanlig navn som er likt i begge bevises ikke av det (DNS-rebinding), så det må stå i listen.
Avvist oppkobling gir HTTP 403 før oppgradering: ingen WebSocket, ingen plass i tilkoblingssporingen, ingen sesjon. Loggen har kun koden `voice_origin_rejected` og et fast felt `hint: "JARVIS_VOICE_ALLOWED_ORIGINS"` (variabelen som må settes); Origin-verdien logges aldri.
Ingen cookies eller ambient autoritet er involvert; en bevist økt kunne heller ikke overtas før (beviset ligger i meldingen). Dette stenger misbruk av lokale ressurser.

### G2: `peerKey`
`X-Forwarded-For` brukes nå KUN når selve socket-adressen er en konfigurert, betrodd proxy (`JARVIS_VOICE_TRUSTED_PROXIES`), og bare som en gyldig IP-adresse (siste element, det proxyen la til). Før stolte vi på enhver loopback-peer, så en lokal prosess kunne rotere headeren og omgå per-peer-grensene (den globale grensen på 16 stod hele tiden).
Nøkkelen er alltid den NORMALISERTE adressen (små bokstaver; `::ffff:1.2.3.4` og `1.2.3.4` gir samme nøkkel, også for socket-adressen). Fra en betrodd proxy faller en `X-Forwarded-For` som ikke er en ren IP-adresse (med port, «unknown», tekst, tom) tilbake til proxyens egen adresse: da deler ALLE klienter bak den ett felles budsjett (fail-safe, men kan gi felles grense). Sett derfor proxyen til å sende ren IP.
Kjent forhold (NOT VERIFIED på NAS): bak Docker-bridge uten betrodd proxy ser alle klienter ut som bro-adressen, så «per peer» er felles for alle. Samme forhold som i API-et. Det er derfor `maxUnprovenPerPeer` holder plass til bevisste enheter.

### G3: ekko-vern
Status: WIRED, men en HEURISTIKK: **PARTIAL**. Mikrofonen står åpen mens Jarvis snakker. Hvis klientens ekkodemping svikter, kommer opplest tekst (også ubetrodd tekst fra e-post/nett) tilbake som STT-tekst og ville blitt en vanlig brukermelding i `/chat`. Vernet sammenligner teksten talegjenkjenningen leverte med teksten som ble lest opp. Ren tekstlikhet: ingen lydbehandling, ingen avhengighet av klienten.

Regelen (fiksrunde 1; `echo-normalize.ts` og `echo-guard.ts`):
1. **Normalisering på begge sider** (det som ble sagt og det som ble hørt) med én ren funksjon: små bokstaver, æ/ø/å og aksenter til ASCII (også skrivemåtene oe/aa/ae), tegnsetting og formattegn (usynlige tegn) fjernes, alle tall (siffer, også «50 000», «14:30», «12.5», og norske tallord og ordenstall, også sammensatte) blir ett plassholder-token `#` og flere i rad slås sammen. En liten, lukket synonymtabell (`SPOKEN_FORM_SYNONYMS`: `%`, `&`, `+`, `kl`, `kr`, `nok`, `nr`, `ca`, `osv`/`m.m.` utelates) dekker symboler og forkortelser som leses som ord, og en like liten og lukket tabell (`CONFUSABLE_LETTERS`) slår de vanligste kyrilliske og greske tegnene sammen med latinske bokstaver de ligner på. Tabellene er hjelpemidler, ikke bevis. Normaliseringen er en heuristikk: formattegn, ordenstall og de vanligste homoglyfene er dekket, men ikke alt. `sanitizeForSpeech` fjerner formattegn før teksten leses opp og huskes.
2. En transkripsjon med minst 3 normaliserte ord forkastes når (a) dekningsregelen slår til (minst 85 % av ordene og 60 % av ordparene finnes i det sagte), ELLER (b) den er et kort ekko (3 til 6 ord) med høyst ett feil ord (alt unntatt ett ord står sammenhengende og i riktig rekkefølge i det sagte, og minst 3 treff), ELLER (c) sammenhengende løp på minst 4 ord som finnes i det sagte dekker minst 60 % av det hørte, eller det som står igjen etter at løpene er fjernet er kortere enn 3 ord.
3. **Delvis ekko:** finnes løp, men ingen av reglene slår til, fjernes løpene og BARE resten sendes videre som brukerens tur (ekko-delen blir aldri en instruks). Loggen har `voice_turn_partial_echo` med lengder og tall, aldri tekst. **Kontrollord (fiksrunde 2):** FØR en forkasting beregnes løp og rest. Er resten 1 til 3 ord og første ord er et av kontrollordene `ja`, `nei`, `ikke`, `stopp`, `vent`, `avbryt`, `ok` og `greit` (lukket liste, `CONTROL_WORDS`), sendes resten videre som delvis ekko i stedet for å forkastes: eierens eget svar overlever, ekko-delen blir fortsatt aldri en instruks. Uten kontrollord forkastes som før.
4. **Vinduet** måles mot når lyden ble hørt (talestart fra øktens måling), ikke når transkripsjonen ble ferdig, og alle biter i én sammenhengende opplesning holdes til `JARVIS_VOICE_ECHO_WINDOW_MS` etter SISTE bits slutt. **«Slutt» (fiksrunde 2)** er siste SENDTE lydramme pluss beregnet spilletid for lyden som står i kø hos klienten (PCM16 mono, adapterens erklærte samplingsrate, samme som klienten får beskjed om; ukjent rate regnes som 24 kHz, ugyldig rate gir en lav reserverate og dermed lengre vern), ikke slutten på syntesen: rask syntese er ferdig lenge før klienten er ferdig med å spille. Beregnet slutt er begrenset til 30 minutter frem i tid (`MAX_AUDIBLE_AHEAD_MS`), og klokka nullstilles når barge-in sender `tts_cancelled`, siden klienten da stopper lyden. Dette er en beregning, ikke en måling: klientens faktiske bufring og ekte TTS-hastighet er **NOT VERIFIED**. Mangler talestart, brukes det tidligste trygge anslaget (heller forkaste et ekko enn å slippe det gjennom; begrenset til vinduet pluss 120 s etterslep). Minnet er begrenset til 4000 ord totalt (eldste biter kastes først og det telles i `voice_echo_memory_evicted`); sammenligningen er begrenset til 1000 hørte ord per transkripsjon.

- Barge-in er uendret (VAD avbryter opplesningen som før); eierens avbrytende tale med NYE ord blir en ny tur.
- En forkastet transkripsjon gir ingen `final`-melding og ingen tur; kun `voice_turn_dropped_echo` med lengde og årsakskode i loggen (aldri tekst).
- Restrisiko: en eier som sier nesten ordrett det Jarvis nettopp sa (fire ord i rad eller mer, eller tre av fire med ett feil) blir ignorert eller får det gjentatte fjernet og må si det med egne ord. Valgt som feil-trygg retning.
- **PARTIAL (ærlig status):** dette er en heuristikk, ikke en garanti. Den som styrer teksten som leses opp kan fortsatt lage ord som talegjenkjenningen skriver annerledes enn de ble lest, så ekko kan komme gjennom. Den strukturelle løsningen er at taleturer får egen proveniens (egen, senere pakke SECFIX5 P10). Hvordan ekte talegjenkjenning faktisk skriver ekko av tall, symboler og støy er **NOT VERIFIED**.
- Ikke dekket (andre pakker): taleturer som egen proveniens/karantene i minneuttrekket er SECFIX5 P10; `replay_final` (klienten oppgir selv transkripsjonen) er uendret og er samme autoritet som chat.

### G4: Browser Gateway
- Alt kontekstarbeid (opprettelse, navigasjon og selve handlingen, f.eks. `page.title()`) har en total frist `WORK_DEADLINE_MS` (25 s, under rutens 30 s). Utløper den lukkes konteksten, plassen frigis og kalleren får 504 `timeout`. `context.close()` har egen frist (5 s), så en hengende lukking heller ikke holder plassen; plassen frigis ALLTID (også om `close()` kaster synkront). En kontekst som lages etter at fristen gikk ut lukkes av den som lager den. Fristene er låst av en test: `WORK_DEADLINE_MS` + `CLOSE_DEADLINE_MS` <= rutens 30 s.
- Presisering: opprydding skjer normalt FØR kalleren får 504, men ved en hengende `close()` kan ruten svare 504 først (samme kropp) mens lukkingen fortsatt pågår.
- Resirkulering (fiksrunde 1): overskrides lukkefristen, kan Chromium ha en «sone-kontekst» igjen. Nettleseren merkes da, og når ingen kall eller helsesjekker er i gang lukkes den (med frist) og neste kall starter en ny. Kall som er i gang drepes aldri av resirkuleringen. Ekte Chromium med en hengende side og en hengende lukking er **NOT VERIFIED** (testene bruker en falsk motor).
- Hypotesen om plasslekkasje var REELL: med en falsk motor som aldri svarer ga to kall varig `busy` (429); testen var rød før fiksen (se rapporten).
- `/health` caches i 5 s (`HEALTH_CACHE_MS`), samtidige kall deler ett motorkall, og en usunn nettleser gir 503 (også cachet). Motorens `healthCheck` har egen frist (8 s). Uautentisert `/health` kan ikke lenger lage en ny kontekst per kall.

### G5: nettleserverktøyet
`browser` er klasse A med fri URL = en bekreftelsesfri GET til en vilkårlig offentlig vert, altså en mulig utvei for data i URL-en etter at ubetrodd innhold er lest. Det står i `FORBIDDEN_MODEL_TOOL_IDS` og `OWNER_ONLY_NAMESPACES` og på ingen modellflate. Testen låser det, og kommentaren sier at det ikke kan åpnes før en NAVNGITT beslutning har avgjort (1) risikoklasse for URL-henting med modellvalgt URL og (2) egress-policy (tillatt-liste over verter eller bekreftelse/taint-krav).

## 2. Flagg og miljøvariabler (alle til `voice`-tjenesten; compose regenerert fra `infra/local/service-env.mjs`)

| Variabel | Standard | Effekt |
|---|---|---|
| `JARVIS_VOICE_ALLOWED_ORIGINS` | tom | Kommaseparerte, eksakte opprinnelser (`https://<navn>`) som i tillegg får åpne tale-WebSocket. Tom = kun IP/localhost-egenopprinnelse og klienter uten Origin. |
| `JARVIS_VOICE_TRUSTED_PROXIES` | tom | Kommaseparerte IP-adresser til proxyer foran gatewayen. Tom = alltid socket-adressen. |
| `JARVIS_VOICE_ECHO_WINDOW_MS` | 10000 | Ekko-vinduet. `0` slår ekko-vernet av. Tom streng = standard. |

Ingen hemmeligheter. G1 til G3 er PÅ som standard (de er sikkerhetsherding; «AV» ville latt hullene stå). Browser Gateway har ingen nye variabler.

## 3. Hva eieren merker
- Åpner du talesiden via en IP-adresse eller `localhost` virker alt som før.
- Åpner du talesiden via et NAVN (f.eks. et tailnet-navn eller en proxy foran API-et) må opprinnelsen settes i `JARVIS_VOICE_ALLOWED_ORIGINS` (f.eks. `https://<ditt-navn>`), ellers avvises tale-WebSocket med 403 og talesiden viser «Tilkoblingsfeil mot voice-gateway».
- Jarvis svarer ikke lenger på sin egen stemme som kommer inn i mikrofonen.
- Ekko på 1 til 2 ord røres ALDRI (bevisst, så «ja», «nei» og «stopp» virker). Det betyr at et «ja» eller «godkjenn» fra en opplesning kan komme tilbake som en tur. Handlinger som krever signert godkjenning påvirkes ikke (de kan ikke gis med et muntlig ord). Handlinger som bare krever et muntlig ja, kan derimot i teorien utløses av ekko. Den egentlige løsningen er egen proveniens for taleturer i den senere pakken (SECFIX5 P10).
- **Restrisiko, kontrollord og tall (fiksrunde 2):** (a) «ja», «nei», «ikke» og de andre kontrollordene sammen med gjentatte ord gir nå en kort rest som tur (1 til 3 ord) i stedet for stille forkasting. (b) Tallverdier bevares IKKE: alle tall er likeverdige i ekkovernet, så en rettelse som bare endrer et tall i et gjentatt spørsmål kan gi en rest som ligner en bekreftelse av det opprinnelige forslaget. Verdibevisst normalisering er `DEFERRED`. (c) Taleturer er aldri signerte godkjenninger; handlinger som krever signert godkjenning påvirkes ikke. (d) Ekko på 1 til 2 ord røres fortsatt aldri. (e) «Alle tall» omfatter nå ordenstall («1.» og «første» er samme token), men ikke «andre», «annen» og «annet», og ordenstall utover den lukkede listen er ikke dekket. (f) Ekkovinduet teller til BEREGNET slutt på avspillingen (siste sendte lydramme pluss beregnet spilletid), ikke til slutten på syntesen; klientens faktiske bufring og ekte TTS-hastighet er **NOT VERIFIED**. (g) En negativ `JARVIS_VOICE_ECHO_WINDOW_MS` slår IKKE av vernet: sesjonen tolker den som ugyldig og bruker standarden (10 s, PÅ), mens `SpokenEchoGuard` alene tolker et vindu på 0 eller mindre som AV. Retningen er fail-closed; bare `0` slår av.
- En nettleserkall som henger gir 504 etter 25 s i stedet for å blokkere plassene.

## 4. Kjente hull (DEFERRED / ikke i dette pakkeomfanget)
- F9-5 (IPv6-former i Browser Gateway sin sperreliste, f.eks. NAT64 i heks) er IKKE rettet her (ikke i ordren). Krever uvanlig ruting for effekt. DEFERRED.
- Taleturer som `spoken`-proveniens og karantene i minneuttrekket: SECFIX5 P10.
- `/status` er fortsatt uautentisert (ingen hemmeligheter; F9-8).
- Voice Gateway har fortsatt ingen egen tjenesteidentitet mot Core (F9-6); autoriteten er beviset og grantet.
- Ekko-vernet er tekstbasert og **PARTIAL** (se G3): en STT som forvansker ekkoet sterkt slipper gjennom, og en som styrer teksten kan lage ord som gjenkjennes annerledes enn de skrives. Barge-in-VAD, klientens ekkodemping og vernet er lag, ikke garantier. Ekte talegjenkjenning på ekko er **NOT VERIFIED**.
- Ekko på 1 til 2 ord røres aldri (se §3).
- Kjent begrensning, `DEFERRED` (Browser Gateway): nettleseren resirkuleres først når ALL aktivitet er 0 (kall og helsesjekker), så under vedvarende overlappende kall kan sone-kontekster hope seg opp før den byttes ut.
- Kjent begrensning, `DEFERRED` (ekkovern): jo mer tekst som nylig er lest opp (minnet er begrenset til 4000 ord), jo flere falske treff kan vernet gi på eierens egne tilfeldige gjentakelser.
- `X-Forwarded-For` bak Docker-bridge: se G2.

## 5. NAS-verifisering (NOT VERIFIED; eierens trinn)
1. Oppdater og start `voice`-tjenesten på nytt. Åpne talesiden på den adressen du vanligvis bruker.
2. Kobler talesiden til som før? Hvis du bruker et navn og får tilkoblingsfeil: sett `JARVIS_VOICE_ALLOWED_ORIGINS` til sidens opprinnelse og start `voice` på nytt. Bekreft deretter at det virker.
3. Prøv en fremmed opprinnelse fra en terminal: `curl -i -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" -H "Origin: https://fremmed.example" http://127.0.0.1:3020/` skal gi `403 Forbidden`.
4. Ekko: be Jarvis lese opp noe langt (f.eks. dagens kalender) med høyttaler og mikrofon nær hverandre, uten ekkodemping. Verifiser i loggen at `voice_turn_dropped_echo` forekommer ved ekko og at det ikke blir en ny tur. Si deretter noe annet midt i opplesningen: opplesningen skal avbrytes og din tale bli en tur (barge-in).
5. Browser Gateway: `docker compose ps` skal vise `healthy`; gjentatte `GET /health` innen 5 s skal ikke gi flere nettleserkontekster (se loggen).
6. Per-peer: bak Docker-bridge og Tailscale Serve, mål hva `peerKey` faktisk blir (alle ser like ut?) og avgjør om `JARVIS_VOICE_TRUSTED_PROXIES` skal settes til proxyens adresse.

## 6. Rollback / av-bryter
- Ekko-vern av: `JARVIS_VOICE_ECHO_WINDOW_MS=0`.
- Origin-kontroll: ingen av-bryter (bevisst); utvid i stedet `JARVIS_VOICE_ALLOWED_ORIGINS`. Full tilbakerulling = revertér commitene til pakken.
- G4 og G5 har ingen flagg. Ingen migrasjon, ingen dataendring.

## 7. Tester (kjøres uten DB, bortsett fra `voice-e2e`)
`pnpm exec vitest run --maxWorkers=2 apps/voice-gateway apps/browser-gateway modules/tool-gateway/test/secfix10-browser-model-guard.test.ts`
`voice-e2e.test.ts` bruker embedded Postgres og må kjøres som OS-brukeren `postgres`.
