# WP-SECFIX10: gateway-herding (Voice Gateway og Browser Gateway)

Status: DORMANT-fri herding (ingen nye funksjoner; strammer inn eksisterende flater). Alt under er `NOT VERIFIED` på NAS til eieren har kjørt trinnene i §5.
Grunnlag: funn F9-1 (ekko-leddet), F9-2, F9-3, F9-4 i gateway-revisjonen; beslutninger G1 til G5 fra leads ordre (mandat D-497).
Risikoklasse: R-MED. Ingen migrasjon. Voice Gateway forblir egen prosess (CLAUDE.md regel 5); ingen av endringene importerer fra `apps/api`.

## 1. Hva er bygget

| Punkt | Funn | Status | Kode | Test |
|---|---|---|---|---|
| G1 Origin-kontroll på tale-WebSocket | F9-2 | WIRED | `apps/voice-gateway/src/origin-policy.ts`, `verifyClient` i `server.ts` | `test/secfix10-origin.test.ts`, `test/secfix10-main-process.test.ts` |
| G2 `peerKey` stoler ikke blindt på `X-Forwarded-For` | F9-2 | WIRED | `peerKey`/`parseTrustedProxies` i `limits.ts` | `test/secfix10-origin.test.ts`, `test/wpv2-k2-capacity.test.ts` |
| G3 Ekko-vern (Jarvis hører ikke seg selv) | F9-1 | WIRED | `apps/voice-gateway/src/echo-guard.ts`, `session.ts` (`speakNext`, `finishTurn`) | `test/secfix10-echo.test.ts` |
| G4 Browser Gateway tåler en hengende side | F9-3 | WIRED | `apps/browser-gateway/src/browser-engine.ts` (frist, lukking, frigjøring), `server.ts` (`/health`-cache, 504) | `test/secfix10-availability.test.ts` |
| G5 `browser` forblir forbudt på modellflaten | F9-4 | KUN VAKT (ingen ny kode) | kommentar ved `FORBIDDEN_MODEL_TOOL_IDS` i `modules/tool-gateway/src/model-tool-surface.ts` | `modules/tool-gateway/test/secfix10-browser-model-guard.test.ts` |

### G1: Origin-kontroll
Nettleseren setter alltid `Origin` på en WebSocket-oppkobling, og en nettside kan ikke endre den. Uten kontroll kunne en vilkårlig side i eierens nettleser åpne `ws://<gateway>` og bruke lokal STT/TTS (CPU) i en ubevist økt. Regler (`isOriginAllowed`):
- manglende `Origin` tillates (native klienter);
- ugyldig, `null`, ikke http(s), eller med sti/søk/hash/innlogging avvises (også tom header);
- opprinnelse i `JARVIS_VOICE_ALLOWED_ORIGINS` tillates (eksakt skjema + vert + port; ingen jokere);
- «sidens egen opprinnelse» tillates når verten i `Origin` er lik verten i `Host` OG verten er en IP-adresse eller `localhost` (port og skjema kan avvike: siden bor på API-porten, gatewayen på sin egen). Et vanlig navn som er likt i begge bevises ikke av det (DNS-rebinding), så det må stå i listen.
Avvist oppkobling gir HTTP 403 før oppgradering: ingen WebSocket, ingen plass i tilkoblingssporingen, ingen sesjon. Loggen har kun koden `voice_origin_rejected`; Origin-verdien logges aldri.
Ingen cookies eller ambient autoritet er involvert; en bevist økt kunne heller ikke overtas før (beviset ligger i meldingen). Dette stenger misbruk av lokale ressurser.

### G2: `peerKey`
`X-Forwarded-For` brukes nå KUN når selve socket-adressen er en konfigurert, betrodd proxy (`JARVIS_VOICE_TRUSTED_PROXIES`), og bare som en gyldig IP-adresse (siste element, det proxyen la til). Før stolte vi på enhver loopback-peer, så en lokal prosess kunne rotere headeren og omgå per-peer-grensene (den globale grensen på 16 stod hele tiden).
Kjent forhold (NOT VERIFIED på NAS): bak Docker-bridge uten betrodd proxy ser alle klienter ut som bro-adressen, så «per peer» er felles for alle. Samme forhold som i API-et. Det er derfor `maxUnprovenPerPeer` holder plass til bevisste enheter.

### G3: ekko-vern
Mikrofonen står åpen mens Jarvis snakker. Hvis klientens ekkodemping svikter, kommer opplest tekst (også ubetrodd tekst fra e-post/nett) tilbake som STT-tekst og ville blitt en vanlig brukermelding i `/chat`. Nå forkastes en transkripsjon som både (a) har minst 3 ord, (b) har minst 85 % av ordene sine blant ordene Jarvis sa i vinduet, og (c) har minst 60 % av ordparene sine blant det som ble sagt. Vinduet er så lenge en opplesningsbit spilles, og 10 s etter at den ble ferdig eller avbrutt. Ren tekstlikhet: ingen lydbehandling, ingen avhengighet av klienten.
- Korte svar (1-2 ord, «ja», «stopp») røres aldri. Barge-in er uendret (VAD avbryter opplesningen som før); eierens avbrytende tale blir en ny tur med mindre den i hovedsak gjengir det som ble sagt.
- En forkastet transkripsjon gir ingen `final`-melding og ingen tur; kun `voice_turn_dropped_echo` med lengde i loggen (aldri tekst).
- Restrisiko: en eier som tilfeldig sier nesten ordrett det Jarvis nettopp sa (3+ ord) blir ignorert og må si det på nytt med egne ord. Valgt som feil-trygg retning.
- Ikke dekket (andre pakker): taleturer som egen proveniens/karantene i minneuttrekket er SECFIX5 P10; `replay_final` (klienten oppgir selv transkripsjonen) er uendret og er samme autoritet som chat.

### G4: Browser Gateway
- Alt kontekstarbeid (opprettelse, navigasjon og selve handlingen, f.eks. `page.title()`) har en total frist `WORK_DEADLINE_MS` (25 s, under rutens 30 s). Utløper den lukkes konteksten, plassen frigis og kalleren får 504 `timeout`. `context.close()` har egen frist (5 s), så en hengende lukking heller ikke holder plassen. En kontekst som lages etter at fristen gikk ut lukkes av den som lager den.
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
- En nettleserkall som henger gir 504 etter 25 s i stedet for å blokkere plassene.

## 4. Kjente hull (DEFERRED / ikke i dette pakkeomfanget)
- F9-5 (IPv6-former i Browser Gateway sin sperreliste, f.eks. NAT64 i heks) er IKKE rettet her (ikke i ordren). Krever uvanlig ruting for effekt. DEFERRED.
- Taleturer som `spoken`-proveniens og karantene i minneuttrekket: SECFIX5 P10.
- `/status` er fortsatt uautentisert (ingen hemmeligheter; F9-8).
- Voice Gateway har fortsatt ingen egen tjenesteidentitet mot Core (F9-6); autoriteten er beviset og grantet.
- Ekko-vernet er tekstbasert: en STT som forvansker ekkoet sterkt (under 85 % ordtreff) slipper gjennom. Barge-in-VAD, klientens ekkodemping og vernet er lag, ikke garantier.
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
