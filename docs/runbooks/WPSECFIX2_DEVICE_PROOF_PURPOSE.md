# WP-SECFIX2: enhetsbevis bundet til formål og innhold, innrulling uten stille overtakelse, ikke-eksporterbar nettleser-nøkkel og strammere CSP (runbook)

**Status: `WIRED` og alltid på (ingen flagg, ingen kompatibilitetsvei), `NOT VERIFIED` på NAS.** Alt er bygget og bevist mot ekte embedded Postgres, ekte HTTP-ruter gjennom den ordinære `main.ts`-sammensetningen og en ekte Chromium. Ingenting er kjørt på eierens NAS, mot en ekte iPhone/Watch/Mac eller i Safari/Firefox, og Swift-klienten er ikke kompilert (ingen Swift-verktøykjede i byggemiljøet). Ingenting her er `VERIFIED`: det krever et kjørt artefakt fra eierens NAS (§10).

Ordforråd (kun disse brukes): `WIRED`, `DORMANT`, `PARTIAL`, `DEFERRED`, `NOT BUILT`, `NOT VERIFIED`.

Gren: `claude/wp-secfix2-device-proof-purpose`. Ingen migrasjon, ingen ny tabell, ingen ny leverandør eller avhengighet (Ed25519-enhetsnøklene er Jarvis-eide og uendret): `CORE_DEPENDENCY_DECISION_REQUIRED=false`.

## 0. Hva er bygget

| Krav | Hva | Status | Kode | Test |
|---|---|---|---|---|
| F1-5 L1 | `POST /devices/challenge` KREVER `purpose` (lukket sett `session`, `voice_session`, `enroll`); formålet lagres sammen med challengen, og hver forbruker oppgir sitt eget | `WIRED` | `apps/api/src/server.ts`, `modules/core/src/services/device-service.ts` | `secfix2-device-proof-route`, `secfix2-device-proof-matrix`, `secfix2-probes` |
| F1-5 L2 | Domeneskilt, signert melding `jarvis.device-proof.v1` + formål + challenge (+ nøkkelavtrykk for `enroll`); ÉN delt ren funksjon | `WIRED` | `packages/contracts/src/device-proof-message.js`, `device-proof.ts` | `packages/contracts/test/device-proof.test.ts`, `device-proof-vectors.json` |
| F1-5 L3 | ALLE klienter i repoet signerer den nye meldingen; en statisk vakt feller enhver klient som signerer den rå challengen | `WIRED` (Swift: `NOT VERIFIED`) | `apps/web/*.html`, `apps/web/device-key.js`, `apps/mobile/Sources/JarvisKit/JarvisClient.swift` | `secfix2-client-guard`, `secfix2-device-key-store` |
| F1-5 L4 | Ingen kompatibilitetsflagg: det gamle formatet (signatur over den rå challengen) og en challenge uten lagret formål avvises alltid | `WIRED` | `modules/core/src/services/device-service.ts` | matrisen del B |
| F4-4 | Nettleserens enhetsnøkkel er en IKKE-eksporterbar `CryptoKey` i IndexedDB, med trygg flytting fra `localStorage` | `WIRED` (Chromium; andre nettlesere `NOT VERIFIED`) | `apps/web/device-key.js` | `secfix2-device-key-store`, `secfix2-device-key-browser` (ekte Chromium) |
| F4-4 d | CSP `connect-src` låst til sidens egen vert på port 3020 pluss eierens eksplisitte verter (kun DNS-navn og IPv4; en IPv6-literal avvises med en tydelig årsak ved oppstart, fiksrunde 1), aldri jokertegn | `WIRED` | `apps/api/src/voice-gateway-hosts.ts`, `server.ts`, `main.ts` | `secfix2-csp-gateway-hosts`, `secfix2-device-proof-flow` |
| W1 | All HTML-innsetting går gjennom `escapeHtml`; oppslagstabeller leses med `Object.hasOwn`; statisk vakt felt en ny ukodet innsetting | `WIRED` | `apps/web/dashboard.html`, `apps/web/index.html` | `secfix2-html-sink-guard` |
| E1 (a) | Innrulling: beviset er bundet til formålet `enroll` OG nøkkelavtrykket av den nye nøkkelen | `WIRED` | `modules/core/src/services/device-enrollment-service.ts` | matrisen del A og C, `secfix2-probes` |
| E1 (b, c) | `device_proof` kan KUN opprette en NY enhetsrad; å bytte nøkkel på en eksisterende rad (den egne, en annen enhets eller en nøkkelløs seed-rad) krever eierens billett (`enrollment_ticket_required`) i ALLE moduser (fiksrunde 1: også den egne raden) | `WIRED` | samme | matrisen del D, `secfix2-device-proof-flow` |
| E1 (d) | Revisjonen sier hvilken enhet som vitnet, hvilken rad som ble endret og forrige/ny nøkkel (fingeravtrykk) | `WIRED` | samme | matrisen del D |
| F3 (fiksrunde 1) | Nøkkeltekst: nøyaktig én offentlig Ed25519-blokk lagres i EN kanonisk form (samme nøkkel gir samme avtrykk uansett skrivemåte); alt annet gir `400 invalid_public_key` (aldri 500); en tilbakekalt nøkkel kan ikke rulles inn igjen i en annen skrivemåte | `WIRED` | `modules/core/src/services/device-service.ts`, `device-enrollment-service.ts` | `secfix2-canonical-device-key` |
| E1 (e) | `countUnreviewedStepUpDevices` teller også rader som en annen enhet re-nøklet (også i `observe`) | `WIRED` (Autoritet-senteret: `PARTIAL`, se §13) | `modules/core/src/services/device-service.ts` | matrisen del E |
| W2 | Binding av talebeviset til mottaker | `DEFERRED` (egen pakke; CSP-låsen i F4-4 d er beskyttelsen som gjelder) | | |
| F1-2 | Step-up for en annen sti | flyttet til arbeidspakken SECFIX6; ikke bygget her | | |

## 1. Meldingsformatet (F1-5 L2)

Det klienten signerer er ALDRI den rå challengen. Meldingen er linjer atskilt med ett linjeskift, uten avsluttende linjeskift, signert med Ed25519 over UTF-8-bytene:

```
jarvis.device-proof.v1
<formål: session | voice_session | enroll>
<challenge>
<kun for enroll: SHA-256 (64 små heksadesimale tegn) av den NYE enhetens offentlige nøkkel, SPKI DER>
```

* Domeneskillet `jarvis.device-proof.v1` gjør at en signatur laget for noe annet (godkjenning, konstitusjon, en rå challenge) aldri kan gjenbrukes som enhetsbevis, og omvendt.
* `enroll` krever nøkkelavtrykket og de andre formålene avviser det: ett format per formål, ingen tvetydighet. Challengen er synlig ASCII (1 til 256 tegn, ingen blanke), så linjeskillet er entydig.
* ÉN byggefunksjon (`buildDeviceProofMessage`, vanlig JavaScript uten avhengigheter). Serveren (`DeviceService.verifyChallenge`) og alle Node-klienter importerer den; nettsidene får DEN SAMME kildeteksten satt inn i siden (`deviceProofBrowserSource()`, nonce-skript, ingen håndskrevet kopi); Swift-klienten er en håndport som er låst mot testvektorene i `packages/contracts/test/device-proof-vectors.json`.
* Nøkkelavtrykket er SHA-256 av nøkkelens SPKI DER (`deviceKeyDigestFromPem`), ikke av PEM-teksten.

## 2. `/devices/challenge` og forbrukerne (F1-5 L1)

`POST /devices/challenge` med `{"device_id": "...", "purpose": "session" | "voice_session" | "enroll"}`:

* `purpose` er obligatorisk og et lukket sett; manglende eller ukjent formål, ukjente felt og ugyldig `device_id` gir `400 malformed_request`. Grensen mot fylling av minnet gir `429 rate_limited` (uendret). Ruten har fortsatt den strenge per-IP-grensen for autentiseringsrutene.
* Challengene ligger KUN i minnet i `DeviceService` (ingen tabell, ingen migrasjon): levetid 60 sekunder, høyst 10 utestående per enhet (den eldste fjernes) og 5000 totalt.
* Engangs: challengen forbrukes ved første forsøk fra riktig enhet. En annen enhets forsøk brenner den ikke; et forsøk med feil formål brenner den. En challenge uten lagret formål (noe gammel kode kunne ha laget) er ugyldig for alle forbrukere.

| Rute | Forbruker | Formål (forbrukeren oppgir det selv) |
|---|---|---|
| `POST /session/authorize` | `ChannelSessionAuthority` | `session` |
| `POST /voice/session/authorize` | `VoiceSessionAuthority` | `voice_session` |
| `POST /devices/register` med `device_proof` | `DeviceEnrollmentService.enroll` | `enroll` med nøkkelavtrykket av den nye nøkkelen |

Det gamle kallet `verifyChallenge(tenant, enhet, challenge, signatur, person)` kompilerer ikke lenger (bindingen står før `personId`), og ved kjøring gir det `null`: aldri en stille aksept. Beviset er fortsatt bundet til den PÅSTÅTTE personen og tenanten.

## 3. Klientene (F1-5 L3)

Eneste utsteder av challenger er serverruten. Alle kallere i repoet (vakten under skanner all ikke-test kode i `apps`, `packages`, `modules`, `ops`, `infra`, `scripts` og `tools`; ingen skript eller CLI i repoet signerer en challenge, og klienter utenfor repoet er ikke funnet):

| Klient | Formål | Merknad |
|---|---|---|
| `apps/web/index.html` (forsiden/samtale) | `session` | `JarvisDeviceKey.signChallenge(privateKey, deviceId, "session")` |
| `apps/web/dashboard.html` | `session` | samme |
| `apps/web/control.html` | `session` | samme; innrulling i nettleseren er kun billett (`/control?enroll=<billett>`), uten enhetsbevis |
| `apps/web/voice.html` | `voice_session` | samme |
| `apps/web/command.html` | ingen | skallet (iframes) leser aldri nøkkelen og signerer ikke |
| `apps/mobile/Sources/JarvisKit/JarvisClient.swift` | `session`, `enroll` | håndport av byggefunksjonen; den døde `proveDevice`-funksjonen (kalte den fjernede verifiseringsruten) er slettet |

Sidene får de delte skriptene (meldingsbyggeren og `device-key.js`) SATT INN i siden ved serving (stedfortrederen `<!--JARVIS_DEVICE_KEY_SCRIPT-->` i `renderStaticPage`); CSP tillater fortsatt kun nonce-skript, og det finnes ingen ekstra ressurs å nå.

`apps/api/test/secfix2-client-guard.test.ts` er den statiske vakten (hver detektor har en positiv kontroll med syntetisk kode som SKAL felles, så en vakt som ikke ser noe aldri blir stille grønn). Den feller: (1) en ny fil som kaller `/devices/challenge` uten å stå i den LUKKEDE listen (serveren, `device-key.js`, Swift-klienten), (2) en klient som signerer den rå challengen (nettleser, Swift og Node), (3) en nettside som har egen nøkkelkode eller ikke setter inn de delte skriptene før sitt eget, (4) at nettskriptet og Swift-klienten ikke bruker den delte meldingen, ikke sender `purpose` eller har et annet domene/andre formål enn kontraktene, og (5) at `DeviceService` verifiserer noe annet enn den domeneskilte meldingen.

## 4. Innrulling: regel E1 (F10-1, F10-4)

Gjelder `DeviceEnrollmentService.enroll` for `device_proof` (en eksisterende enhet vitner for en ny nøkkel). Billettveien (eierens engangsbillett) er den eneste veien for alt som ikke står her.

1. **(a) Bundet til innholdet:** beviset er utstedt for `enroll`, og meldingen inneholder SHA-256 av den nye nøkkelen. Samme bevis kan ikke innrullere en annen nøkkel.
2. **(b) Et bevis oppretter kun en NY enhetsrad, i ALLE moduser:** en signatur fra enhet A kan opprette en NY enhetsrad. Å bytte nøkkel på en EKSISTERENDE rad avvises med `enrollment_ticket_required`, og det gjelder alle slike rader: en annen enhets, enhetens egen og en nøkkelløs seed-rad. Det gjelder i `observe` (standard) så vel som `enforce`. En enhet kan ikke bytte nøkkel uten eierens billett, og tillit (grants, step-up) følger aldri med en ny nøkkel uten eierens handling. Avslaget kommer før noe skrives: raden og alle grants står urørt. Regel R-B fra WP-S1 (kun `enforce`) er uendret og kommer i tillegg; når R-B også ville nektet i `observe`, skrives `device.enrollment_would_deny` sammen med avslaget.
3. **(c) Billetten som re-nøkler:** eierens billett er den eneste veien til å bytte nøkkel på en eksisterende rad og til å ta i bruk en nøkkelløs seed-rad. Billetten kan være bundet til én rad (`--device <id>`; da gjelder den bare den raden) eller gjelde personen (utstedt uten `--device`, for eksempel av `ops/nas/enroll-device.sh`; da kan den brukes mot enhver rad hos personen, også en annen enhets). En vellykket billett-innrulling av en eksisterende rad kaller tilbake alle åpne grants for raden.
4. **(d) Revisjon:** `device.enrolled` har `authorizing_device_id` (enheten som vitnet; `null` for billett), `previous_key_fingerprint` og `new_key_fingerprint` (aldri nøklene). `device.enrollment_denied` med `enrollment_ticket_required` har regelen (`device_proof_existing_row`), modusen, vitnende enhets id og type, målradens type og om den hadde nøkkel, `previous_key_fingerprint` og `attempted_key_fingerprint`.
5. **(e) Telling før `enforce`:** `DeviceService.countUnreviewedStepUpDevices` (vises som `stepup_binding.legacy_label_step_up_devices` i `POST /infra/status`, kun eieren) teller nå også AKTIVE step-up-rader der den SISTE `device.enrolled`-hendelsen var en annen enhets `device_proof`. Det er rader som kan ha blitt re-nøklet av en annen enhet i `observe` før denne pakken. En senere billett-innrulling blir den siste hendelsen og rydder raden. Dette lukker «Rest av regel R-B» (rad 6 i `NOT COVERED`-tabellen i `WPS1_STEPUP_CHANNEL_BINDING.md` §11) for re-nøklingsveien.

Hvilke innrullinger som går uten billett (alt annet krever billett): kun første innrulling av en NY enhetsrad fra en eksisterende enhets bevis (`enroll`). Alt som berører en eksisterende rad, også enhetens egen, krever eierens billett.

**Nøkkeltekst (fiksrunde 1, F3):** `canonicalDeviceKeyPem` (`device-service.ts`) kontrollerer nøkkelen FØR noe annet i `enroll` (og i `registerDeviceOn`/`registerDeviceTrusted`): teksten må være nøyaktig én blokk `-----BEGIN PUBLIC KEY-----` ... `-----END PUBLIC KEY-----` uten noe rundt (ingen privat nøkkel, ingen to blokker, ingen kommentar), høyst 1024 tegn, kun synlig ASCII og vanlige blanke (ingen NUL eller andre kontrolltegn), kroppen kun base64 og nøyaktig én Ed25519-SPKI. Alt annet gir `400 invalid_public_key` uten at billetten brukes og uten at noe lagres; en gyldig nøkkel av en annen type gir `unsupported_key_type` som før. Den KANONISKE teksten (SPKI i 64-tegns linjer, ett linjeskift på slutten, slik nettleseren og Node skriver den) er det som lagres og det revisjonens avtrykk (`previous_key_fingerprint`, `new_key_fingerprint`, `attempted_key_fingerprint`) regnes av, så samme nøkkel gir samme avtrykk uansett linjeskift eller linjelengde. Tilbakekallingsregisteret (`revoked_device_keys`) sjekkes mot BÅDE avtrykket av teksten slik den ble gitt og av den kanoniske, og en tilbakekalling skriver begge: en tilbakekalt nøkkel kan ikke rulles inn igjen i en annen skrivemåte. Rader og registerposter fra før står uendret (ingen migrasjon); en eldre registerpost med kun avtrykket av en ikke-kanonisk tekst treffer fortsatt kun akkurat den teksten.

## 5. Nettleserens enhetsnøkkel (F4-4)

`apps/web/device-key.js` er ÉN delt, innebygd implementasjon (`JarvisDeviceKey`) for alle fire sidene som bruker nøkkelen.

* **Lagring:** IndexedDB-databasen `jarvis-device-key` (versjon 1), objektlager `keys`, post `device` med `privateKey`, `publicKey` og `publicKeyPem`. Den private nøkkelen har `extractable: false`: siden kan signere, men ingen skriptkode (heller ikke en XSS) kan lese ut nøkkelen med `crypto.subtle.exportKey`. Lagringen er per nettleserprofil og adresse (origin), som før.
* **Flytting fra `localStorage["jarvis.devicekey"]`** (første sidelasting etter oppdateringen): den gamle JWK-en importeres med `extractable: false`, lagres med `add` (to faner som starter samtidig kan aldri lage hver sin nøkkel), signering prøves med den LAGREDE nøkkelen og den offentlige nøkkelen sammenlignes etter tilbakelesing, og FØRST DA slettes `localStorage`-oppføringen. Samme offentlige nøkkel: ingen ny innrulling. Enhets-id (`jarvis.deviceid`) ligger fortsatt i `localStorage`.
* **Feil gir aldri stille tap:** feiler noe underveis beholdes den gamle oppførselen, og siden viser et rødt banner øverst med årsaken (norsk tekst i `MESSAGES`): `migration_failed`, `legacy_cleanup_failed`, `conflict` (beskyttet og gammel nøkkel er ulike; den beskyttede brukes, den gamle slettes ikke), `legacy_corrupt` (ny beskyttet nøkkel, enheten må rulles inn på nytt med ny billett).
* **Uten IndexedDB** (privat vindu, blokkert nettstedsdata) og uten gammel nøkkel lages INGEN nøkkel: det finnes ingen reserve som lagrer en eksporterbar nøkkel. Banneret `store_unavailable` forklarer hvorfor enheten ikke kan brukes der.
* Ingen `innerHTML`, ingen `eval`, ingen inline stil (banneret bruker CSSOM).

## 6. CSP og `JARVIS_VOICE_GATEWAY_HOSTS` (F4-4 d)

Før: `connect-src 'self' ws://*:3020 wss://*:3020`, altså Voice Gateway på HVILKEN SOM HELST vert. Nå: `connect-src 'self'` pluss `ws://` og `wss://` for (1) sidens egen vert på port 3020 (utledet fra `Host`-headeren, kun når den er et strengt gyldig vertsnavn; ellers legges ingenting til) og (2) hver eksplisitte vert eieren har satt. Aldri jokertegn, aldri en vilkårlig lagret adresse.

| Flagg | Standard | Effekt |
|---|---|---|
| `JARVIS_VOICE_GATEWAY_HOSTS` | tom (kun sidens egen vert på port 3020) | Kommadelt liste av EKSAKTE verter (`vert` eller `vert:port`, port 1-65535, standardport 3020) der Voice Gateway står når den er på en ANNEN vert enn siden. Kun DNS-navn og IPv4-adresser: en IPv6-literal (`[::1]`) støttes IKKE (bruk et vertsnavn). Jokertegn, skjema, sti, brukerinfo, tomme elementer, port over 65535 eller ugyldig verdi: `api` nekter å starte (`voice_gateway_hosts_invalid_refusing_to_start`; kun koden og eventuelt årsaken logges, aldri verdien). |

Flagget står i `.env.example`, sendes videre av `infra/local/docker-compose.yml` og er med i `infra/local/service-env.mjs`. Eksempel (en egen, ikke-reservert vert må settes av eieren selv): `JARVIS_VOICE_GATEWAY_HOSTS=voice.example:3020`.

**Hvorfor ikke IPv6-literaler (fiksrunde 1, F4):** nettleserens `connect-src` har ingen skrivemåte for en IPv6-adresse i hakeparenteser; en slik kilde ville bli ignorert og tilkoblingen blokkert uten synlig årsak. Derfor avvises den ved oppstart med en tydelig kode i stedet. En side som åpnes på en IPv6-adresse får heller ingen egen gateway-kilde fra `Host`-headeren: åpne siden via vertsnavn, eller sett vertsnavnet i `JARVIS_VOICE_GATEWAY_HOSTS`.

**Ugyldig verdi: `api` starter ikke. Slik ser du det og retter det:**

1. Se loggen: `docker compose --env-file .env -f infra/local/docker-compose.yml logs api`. Den viser én linje med `"msg":"voice_gateway_hosts_invalid_refusing_to_start"` og `"code":"voice_gateway_hosts_invalid"`. Er en av oppføringene en IPv6-literal (begynner med `[` og har `]`), står det i tillegg `"reason":"ipv6_literal_not_supported"`. Verdien selv logges aldri; finn feilen ved å lese `JARVIS_VOICE_GATEWAY_HOSTS` i `.env`.
2. Rett `JARVIS_VOICE_GATEWAY_HOSTS` i `.env`: kommadelte oppføringer, hver `vert` eller `vert:port` med DNS-navn eller IPv4 (`voice.example`, `voice.example:3020`, `192.0.2.11`). IPv6-literal: bruk et vertsnavn som peker til adressen. Ikke jokertegn, skjema (`ws://`), sti, `@`, mellomrom inne i en oppføring eller tomme elementer (heller ikke avsluttende komma). Er du usikker: sett variabelen tom (da gjelder kun sidens egen vert på port 3020).
3. Start `api` på nytt (`docker compose --env-file .env -f infra/local/docker-compose.yml up -d api`) og kontroller at linjen er borte og at `api` er sunn.

## 7. HTML-innsetting (W1)

* `dashboard.html`: `progress_percent` kodes (`escapeHtml(String(Number(...)))`), og `ACTION_META`, `CONNECTOR_BRAND_COLORS` og `CONNECTOR_BRAND_ICONS` leses med `Object.hasOwn` (en nøkkel som `constructor` eller `__proto__` gir reserveverdi, aldri en arvet funksjon i HTML).
* `index.html`: jobbstatusen (`JOB_STATUS_NO`) leses med `Object.hasOwn` og kodes.
* `secfix2-html-sink-guard.test.ts` er en TypeScript-AST-vakt over ALLE sidene i `apps/web` (inkludert den innsatte meldingsbyggeren): hver innsetting (`innerHTML`, `outerHTML`, `srcdoc`, `insertAdjacentHTML`, `document.write`/`writeln`, `createContextualFragment`, `setHTMLUnsafe`) må bestå av konstanter, `escapeHtml(...)`, tall, lokale variabler med bare trygge tilordninger eller kjente trygge former; hver tabelloppslag som når en innsetting må være `Object.hasOwn`-vokta. Vakten har 86 positive og 52 negative kontrolleksempler, og tre atferdstester som kjører de ekte funksjonene med fiendtlige inndata. Fiksrunde 1 (F6) utvidet den med innlegging i lister etter at de er laget (`push`, `unshift`, `splice`, `fill`, `liste[i] = v`, `concat`, spredning), de logiske tilordningene `||=`, `&&=` og `??=`, destrukturerende tilordning og løkke-tilordning, `DOMParser` og `execCommand`, og skriving via en nøkkel som lar seg avgjøre statisk (`el[KEY] = v`, sammensatt eller beregnet nøkkel). Former uten statisk svar (en nøkkel som først er kjent ved kjøring, `Reflect.set`, indirekte `eval`, dynamisk opprettede script-elementer og `javascript:`-lenker) ses IKKE: vakten er en snubletråd og ikke et bevis, og det som stopper skript er CSP (`script-src` med nonce, uten `unsafe-eval`). De kjente grensene står i filhodet til `apps/api/test/support/html-sink-ast.ts`, og en test låser at de forblir dokumentert.

## 8. Flagg, data og migrasjon

* **Flagg:** kun `JARVIS_VOICE_GATEWAY_HOSTS` (§6). F1-5 og E1 har bevisst INGEN flagg (L4): å la det gamle formatet stå på ville latt angrepet bestå.
* **Data/tabeller:** ingen nye. Ingen migrasjon (`migrate`-tjenesten har ingenting nytt å kjøre). Challenger er prosessminne. Revisjonsradene har nye payload-felt (§4), ikke nye kolonner.
* **Myndighetsmodell:** (1) en enhet med registrert nøkkel kan bevise seg FOR ETT FORMÅL (økt, tale eller å vitne for en ny nøkkel), og beviset er bundet til person, tenant, enhet, formål og (for `enroll`) den nye nøkkelen; (2) eierens engangsbillett (utstedt på host via `migrate`-tjenesten, `ops/nas/enroll-device.sh` eller `enroll-ticket`-CLI-en) er den eneste myndigheten for første nøkkel til en enhet, for å bytte nøkkel på en annen eksisterende rad og for å ta i bruk en nøkkelløs seed-rad; (3) step-up-kanalene og kanalbindingen fra WP-S1 er uendret.

## 9. Hva eieren merker ved utrulling

1. **Åpne faner må lastes på nytt.** En fane lastet FØR oppdateringen ber om en challenge uten `purpose` (avvises med 400) og signerer den rå challengen (ville blitt avvist uansett). Last dashbord, forsiden, tale og kontrollsenter på nytt etter at `api` er oppdatert. Eksisterende grants/økter er ikke endret av pakken (grant-verifiseringen er uberørt) og utløper som før; kun NY innlogging (`/session/authorize`, `/voice/session/authorize`) og ny innrulling krever det nye beviset.
2. **Bruker du iPhone/Watch/Mac-appen, må den bygges på nytt** med den oppdaterte `JarvisKit` og installeres samtidig med oppdateringen av `api`: en gammel bygg sender `/devices/challenge` uten `purpose`, får 400 og får ingen ny økt før den er oppdatert. Det finnes ingen kompatibilitetsvei (L4). `NOT VERIFIED` (Swift er ikke kompilert).
3. **Nøkkelen flyttes stille** ved første sidelasting per nettleser: samme offentlige nøkkel, ingen ny innrulling, og `jarvis.devicekey` forsvinner fra nettleserens `localStorage`. Et rødt banner øverst betyr at flyttingen ikke gikk (§5): siden virker som før, men nøkkelen er ikke beskyttet; last på nytt eller se meldingen.
4. **Nøkkelen kan ikke lenger kopieres ut av nettleseren** (heller ikke av deg): en ny nettleser eller et nytt vindu er en NY enhet som må rulles inn med billett (som før).
5. **Å bytte nøkkel på en eksisterende enhetsrad fra et bevis gir nå avslag** (`device.enrollment_denied`, årsak `enrollment_ticket_required`), også i `observe`, og også for enhetens egen rad (fiksrunde 1). Bruk en billett (kommandoen står i `WPS1_STEPUP_CHANNEL_BINDING.md` §5; `--device <id>` binder billetten til én rad, og `--kind` er påkrevd):

   ```
   docker compose --env-file .env -f infra/local/docker-compose.yml run --rm --no-deps migrate \
     node --experimental-transform-types apps/api/src/enroll-ticket-main.ts --kind <type> --device <device_id>
   ```

   Nøkkelløse seed-rader tas bare i bruk med billett. For en ny nettleser er veien uendret: `ops/nas/enroll-device.sh`.
6. **Mistet en nettleser nøkkelen** (nettstedsdata tømt, ny profil, nytt operativsystem; en ikke-eksporterbar nøkkel kan ikke gjenopprettes)? Enheten kan ikke selv bytte nøkkel, så siden viser innrulleringsskjemaet og meldingen om at den trenger en billett fra eieren. Hent en ny billett for den samme raden (`enroll-ticket-main.ts --kind <type> --device <device_id>`, kommandoen over, eller `ops/nas/enroll-device.sh` for en billett som gjelder personen) og åpne siden med `?enroll=<billett>`: den gamle nøkkelen og alle åpne grants for raden kalles tilbake, og den nye nøkkelen er enhetens eneste. Uten billett får nettleseren ingen ny økt. En NY enhetsrad kan også opprettes fra en annen innrullert enhets bevis (for klienter som støtter det): den får typen `legacy_unknown`, kan aldri oppfylle step-up og er innskrenket til du har rullet den inn med billett. Den gamle raden består uendret til du tilbakekaller den.
7. **Telleren før `enforce` kan gå opp.** `stepup_binding.legacy_label_step_up_devices` i `POST /infra/status` teller nå også rader som en annen enhet re-nøklet. Gå gjennom listen (§10 trinn 7) FØR du slår på `JARVIS_STEPUP_CHANNEL_BINDING=enforce` (WPS1 §7 trinn 5): rull de du ikke gjenkjenner inn på nytt med billett eller tilbakekall dem.
8. **Tale-siden på en annen vert enn siden selv:** står Voice Gateway på en annen vert enn siden, blokkerer nettleseren tilkoblingen til du setter `JARVIS_VOICE_GATEWAY_HOSTS` (§6). Standardoppsettet (samme vert, port 3020) virker uten flagg.
9. **En feil som fantes fra før er rettet:** innrulling via lenken `/control?enroll=<billett>` kastet en initialiseringsfeil i `control.html` (funnet av den ekte Chromium-testen) og virker nå. Billetten fjernes fra adresselinjen og historikken med en gang siden åpnes (før innrullingen), og en test låser det.
10. Revisjonsradene for innrulling har nye felt (§4); ingenting i kontrollsentrene er endret bortsett fra tallet i `/infra/status`.

## 10. Eierens verifikasjon på NAS (alle trinn `NOT VERIFIED` til de er kjørt)

Bruk en testenhet/sandbox-tenant for trinn som endrer enheter; produksjonsenheter røres kun på de trinnene som sier det.

1. **Sikkerhetskopi og utrulling:** ta sikkerhetskopi etter vanlig rutine, oppdater koden og bygg om og start `api` (bildet må bygges om: sidene ligger i bildet). Ingen migrasjon. Sett `JARVIS_VOICE_GATEWAY_HOSTS` kun hvis Voice Gateway står på en annen vert enn siden. Kontroller at `api` starter (ingen `voice_gateway_hosts_invalid_refusing_to_start` i loggen; står den der, er verdien ugyldig, se rettelsen i §6, og husk at IPv6-literaler ikke støttes).
2. **Last alle åpne faner på nytt** og logg inn på dashbordet og forsiden. Forventet: ingen rødt banner, økten opprettes. I nettleserens utviklerverktøy (Application) skal `localStorage` ikke lenger ha `jarvis.devicekey`, og IndexedDB skal ha `jarvis-device-key` med post `device`.
3. **Kontroller at nøkkelen ikke kan eksporteres** (utviklerverktøyets konsoll på en side fra Jarvis):

   ```
   const open = indexedDB.open("jarvis-device-key");
   open.onsuccess = () => {
     const get = open.result.transaction("keys").objectStore("keys").get("device");
     get.onsuccess = async () => {
       console.log("extractable:", get.result.privateKey.extractable); // forventet: false
       try { await crypto.subtle.exportKey("pkcs8", get.result.privateKey); console.log("EKSPORT LYKTES (feil)"); }
       catch (e) { console.log("eksport avvist (riktig):", e.name); }
     };
   };
   ```
4. **Tale:** åpne talesiden og start en økt; forventet at WebSocket kobler til Voice Gateway. Sjekk responshodet `content-security-policy` på siden (utviklerverktøyets Network): `connect-src` skal inneholde kun `'self'` og de eksakte `ws://`/`wss://`-oppføringene for vert:3020 (sidens egen vert og eventuelle verter du satte), aldri `*`. Står siden bak Tailscale Serve eller en annen proxy: bekreft at sidens vert i policyen er adressen du bruker i nettleseren (proxyens `Host`-header er `NOT VERIFIED`); ellers sett `JARVIS_VOICE_GATEWAY_HOSTS`.
5. **iPhone/Watch/Mac:** bygg og installer appen på nytt og logg inn; innrull en NY testenhet fra en eksisterende enhets bevis (`enroll`). `NOT VERIFIED`.
6. **E1:** forsøk å bytte nøkkel på en eksisterende testenhet (en annen enhets rad og enhetens egen) fra en enhet som vitne: forventet avslag i begge tilfeller, og raden og grantene står urørt. Bytt deretter nøkkel på samme rad med en billett (§9 pkt 5): forventet at den nye nøkkelen virker, at den gamle avvises og at åpne grants for raden er tilbakekalt. Kontroller revisjonen:

   ```
   docker compose -f infra/local/docker-compose.yml exec -T postgres psql -U postgres -d jarvis -c \
     "SELECT at, device_id, reason, payload->>'rule' AS regel, payload->>'authorizing_device_id' AS vitnet_av,
             payload->>'previous_key_fingerprint' AS forrige_noekkel, payload->>'attempted_key_fingerprint' AS forsokt_noekkel
        FROM audit_events WHERE type = 'device.enrollment_denied' ORDER BY audit_id DESC LIMIT 20;"
   ```

   og at en vellykket innrulling viser hvem som vitnet:

   ```
   docker compose -f infra/local/docker-compose.yml exec -T postgres psql -U postgres -d jarvis -c \
     "SELECT at, device_id, payload->>'enrollment_method' AS metode, payload->>'authorizing_device_id' AS vitnet_av,
             payload->>'previous_key_fingerprint' AS forrige_noekkel, payload->>'new_key_fingerprint' AS ny_noekkel
        FROM audit_events WHERE type = 'device.enrolled' ORDER BY audit_id DESC LIMIT 20;"
   ```
7. **Telling før `enforce`:** `POST /infra/status` (eier) og se `stepup_binding.legacy_label_step_up_devices`. Listen over radene som tellingen tar med utover `legacy_label` (siste innrulling var en annen enhets bevis):

   ```
   docker compose -f infra/local/docker-compose.yml exec -T postgres psql -U postgres -d jarvis -c \
     "SELECT d.tenant_id, d.person_id, d.device_id, d.device_kind, le.payload->>'authorizing_device_id' AS vitnet_av, le.at
        FROM devices d
        JOIN (SELECT DISTINCT ON (device_id) device_id, payload, at FROM audit_events
               WHERE type = 'device.enrolled' AND device_id IS NOT NULL ORDER BY device_id, audit_id DESC) le ON le.device_id = d.device_id
       WHERE d.revoked_at IS NULL AND d.device_kind IN ('iphone', 'mac', 'windows', 'web_browser', 'api_client')
         AND le.payload->>'enrollment_method' = 'device_proof'
         AND COALESCE(le.payload->>'authorizing_device_id', '') <> d.device_id
       ORDER BY le.at DESC;"
   ```

   Hver rad: gjenkjenner du vitnet, rull enheten inn på nytt med billett (da blir billetten den siste hendelsen); ellers tilbakekall enheten.

## 11. Rollback / av-bryter

Det finnes ingen av-bryter for F1-5 og E1 (L4: ingen kompatibilitetsflagg, bevisst). Rollback er å tilbakeføre pakkens merge-commit og bygge om `api` (og klientappene). Kjente følger, i denne rekkefølgen:

1. **Nettlesere som allerede har flyttet nøkkelen** har ikke lenger `localStorage["jarvis.devicekey"]`, og en IndexedDB-nøkkel uten eksportrett kan ikke legges tilbake. De gamle sidene lager da en NY nøkkel for samme enhets-id, og enheten må rulles inn på nytt med billett. Det finnes ingen måte å gjenopprette den gamle nøkkelen (det er hele poenget med F4-4).
2. En eldre `api` forventer det gamle kallet: en klient som sender `purpose` (iPhone/Watch/Mac-appen bygget med pakken) må tilbakeføres samtidig. Hva en gammel `api` svarer på feltet `purpose` er `NOT VERIFIED`.
3. Ingen data å rulle tilbake: ingen migrasjon, challenger er prosessminne, og revisjonsradene er append-only (de nye feltene blir stående og skader ikke).
4. CSP-låsen kan ikke «slås av»; en vert som mangler åpnes med `JARVIS_VOICE_GATEWAY_HOSTS` (§6).

## 12. Tester og mutanter

Alle DB-tester kjører mot ekte embedded Postgres med RLS-app-rolle og MÅ kjøres som OS-bruker `postgres` (maks 2 arbeidere, `timeout -k 5`):

```
su postgres -s /bin/bash -c 'export HOME=/tmp/pg-home npm_config_manage_package_manager_versions=false PATH=/opt/node22/bin:$PATH NODE_OPTIONS=--max-old-space-size=2048; cd <worktree> && timeout -k 5 1500 pnpm exec vitest run --maxWorkers=2 <filer>'
```

Nye testfiler (alle grønne på endelig kode):

| Fil | Tester | Dekker |
|---|---|---|
| `modules/core/test/secfix2-probes.test.ts` | 18 | Sonder skrevet FØR fiksen (rød-først): 12 av de 16 første feilet på koden før pakken; fiksrunde 1 snudde forventningene for enhetens egen rad (en eksisterende rad krever eierens billett) og la til billettkontrollen og avslagsrevisjonen |
| `modules/core/test/secfix2-device-proof-matrix.test.ts` | 31 | 3x3-matrisen (utstedt, signert, presentert) mot de tre ekte forbrukerne, gammelt format, formålsløs challenge, engangsbruk, feil enhet/person/tenant (også direkte på tjenesten), E1 i `observe`, `enforce` og uten modus (også enhetens egen rad), billettveien, revisjonsfeltene, tellingen, og at SQL-en i §10 kjører mot det ekte skjemaet og stemmer med tellingen |
| `modules/core/test/secfix2-independent-matrix.test.ts` | 353 | Uavhengig tabelltest (fiksrunde 1): signeringen er skrevet i testen fra formatbeskrivelsen i §1, ikke med byggerens funksjoner. 27 kombinasjoner av utstedt, signert og presentert formål pluss replay mot alle tre forbrukerne; enkeltavvik per forbruker med nøyaktig ÉN avslagsverdi per forbruker; E1 uttømmende (6 autoriserende enheter x 9 målrader x 3 moduser); billettveien (3 moduser x 7 målrader x 4 billettvarianter); revisjon av avslag (også et ugyldig bevis ved innrulling), `verifyChallenge` som feiler lukket, personbinding mot alle tre forbrukerne, tellingen mot ekte DB, og kappløp (20 like bevis, to like nye `device_id`, to enheter som forsøker å bytte nøkkel samtidig, og en deterministisk TOCTOU der en billett-innrulling kommer inn mellom lesingen og skrivingen) |
| `modules/core/test/secfix2-challenge-registry.test.ts` | 12 | Challenge-registeret uten database: levetid (utløper nøyaktig etter grensen), tak per enhet (den eldste fortrenges, aldri avvist), globalt tak (avvist, men en enhet som allerede har utestående kan likevel få en ny), utløpte ryddes først, og et utløpt bevis når aldri databasen. Grensene leses fra kodens egne eksporterte konstanter |
| `modules/core/test/secfix2-canonical-device-key.test.ts` | 60 | Nøkkeltekst (F3): kanonisk lagring og avtrykk, avvisning (400, aldri 500) av privatnøkkel, NUL, flere blokker, uvanlig lengde og de to blanketegnene VT og FF (i kroppen og foran blokken), tilbakekalling mot både kanonisk og rå skrivemåte |
| `apps/api/test/secfix2-pem-spellings-route.test.ts` | 26 | Rutetest (fiksrunde 2) mot ekte `createApiServer` og den ekte innrullingstjenesten uten database: tolv skrivemåter av nøkkelteksten som valideringen godtar og normaliserer, men som OpenSSL ikke leser direkte, gir i `observe` og `enforce` `403 authorizing_device_proof_invalid` (aldri 500), fordi avtrykket som binder beviset til nøkkelen regnes av den kanoniske teksten |
| `packages/contracts/test/device-proof.test.ts` | 46 | Meldingsbyggeren, testvektorene, nøkkelavtrykket (SPKI DER), nettleserkilden, avvisning av alle ugyldige former |
| `apps/api/test/secfix2-device-proof-route.test.ts` | 4 | Validering av `/devices/challenge` (obligatorisk formål, ukjente felt, ugyldig id) |
| `apps/api/test/secfix2-device-proof-flow.test.ts` | 24 | Ekte `main.ts` + embedded Postgres: alle tre formål gjennom de ekte rutene, kryssformål og krysspersoner, den ekte innrullingen, eierens billett som eneste vei til ny nøkkel på en eksisterende rad (også i `observe`), siden serveres med de delte skriptene og CSP-header |
| `apps/api/test/secfix2-csp-gateway-hosts.test.ts` | 93 | Parseren for `JARVIS_VOICE_GATEWAY_HOSTS` (gyldige og ugyldige former, grensene for vertsnavn og port, IPv6-literal med tydelig årsak), `Host`-header, `connect-src`, ingen jokertegn og aldri `unsafe-inline`/`unsafe-eval`, `main.ts` nekter å starte |
| `apps/api/test/secfix2-host-header-route.test.ts` | 76 | Den ekte serveren over rå TCP (fiksrunde 1): 36 `Host`-verdier med eksakt forventet `connect-src` og 15 der Nodes parser kan avvise med 400 (da skal ingenting fiendtlig slippe inn), de delte skriptene med nonce på de fire sidene og ikke på skallet, `/devices/register` med uvanlige nøkler (aldri 5xx, ingen stakk eller nøkkeltekst i svaret), og `/devices/challenge` sine grenser (den eldste fortrenges, globalt tak gir 429 med fast kropp, kroppen valideres) |
| `apps/api/test/secfix2-static-page-failmode.test.ts` | 20 | `renderStaticPage` og `sendStaticPage` (F2): vokteren mot `</script` og `<!--` i begge skriptkildene, `$`-sekvenser settes inn ordrett, nonce på ALLE script- og style-elementer, og et avslag gir 500 med nøytral kropp (aldri 200 med tom kropp) |
| `apps/api/test/secfix2-device-key-store.test.ts` | 31 | Nøkkelskriptet i en vm med falsk IndexedDB: ikke-eksporterbar, flytting, hver feilgren (kvote, lagring som leverer feil post, sletting som feiler, konflikt, ødelagt nøkkel, en nøkkel som ikke består selvtesten FØR noe skrives), to faner, signering av den domeneskilte meldingen, det eksporterte objektet er frosset |
| `apps/api/test/secfix2-device-key-browser.test.ts` | 14 | EKTE Chromium mot ekte `main.ts`: `exportKey` kaster, flytting uten tap, innlogging, step-up (web-grantet passerer porten, tale-grantet avvises med kanalen som grunn, både med den ikke-eksporterbare nøkkelen og etter flytting) og tale-bevis, CSP som faktisk blokkerer en vilkårlig vert, eierens billett som eneste vei til ny nøkkel på enhetens egen rad, og hver side ber om SITT formål (skallet har ikke nøkkelskriptet). Hoppes over uten Chromium-binær (`/opt/pw-browsers/chromium` eller `JARVIS_TEST_CHROMIUM_PATH`; CI-bildet har ingen); `JARVIS_REQUIRE_BROWSER_TESTS=1` gjør manglende Chromium til en feil |
| `apps/api/test/secfix2-page-purposes.test.ts` | 10 | Samme sidespørsmål UTEN nettleserbinær (F8): sidens ekte, servede script kjøres i en falsk nettleser; chat, oversikt og kontrollsenter ber om `session`, talesiden ber først ved «Start samtale» og om `voice_session`, signaturen er over meldingen for riktig formål og ugyldig for de andre og for den rå challengen, og bare de fire sidene har de delte skriptene |
| `apps/api/test/secfix2-client-enroll-message.test.ts` | 7 | Kontrollsenteret viser en handlingsrettet tekst ved `403 enrollment_ticket_required` og nullstiller ingenting; de andre sidene har samme tekst (kildekontroll) |
| `apps/api/test/secfix2-client-guard.test.ts` | 14 | Den statiske klientvakten (§3), også for testharnessens enhetshjelper (formålet sendes og signaturen er over den bygde meldingen) |
| `apps/api/test/secfix2-html-sink-guard.test.ts` | 159 | W1: AST-vakten (§7) med 86 positive og 52 negative kontrolleksempler, `escapeHtml` per side med eksakt utdata, `renderRich`, tre atferdstester |

I tillegg er ca. 35 eksisterende testfiler flyttet til det nye kallformatet (formål og domeneskilt melding); ingen er svekket. Støttefilene `apps/api/test/support/fake-dom.ts` (falsk nettleser med IndexedDB; fiksrunde 1: dokumentlyttere, `sessionStorage`, `dataset`, `requestAnimationFrame` og `globals` slik at chat, oversikt og tale kan kjøres) og `support/html-sink-ast.ts` (skanneren) er nye eller utvidet.

**Mutanter, første runde: 78 egne, 78 drepte på endelig kode** (fiksrunde 1 står under tabellen). Hver mutant er én enkelt kodeendring mot selve sikkerhetsregelen (ikke tilfeldige operatorer), kjørt som en egen harness som muterer filen på plass, kjører de relevante testfilene og skriver originalinnholdet tilbake (aldri `git checkout`/`stash`). Første kjøring av de 74 mutantene ut over de tre W1-tilbakeføringene: 68 drepte og 6 overlevende. Alle seks var hull i testene, ikke i regelen, og er lukket med nye påstander (ingen mutant er forklart bort som ekvivalent): personbindingen direkte på tjenesten, to ekstra feilgrener i nøkkelflyttingen, signeringsprøven av den lagrede nøkkelen, at engangsbilletten fjernes fra adresselinjen, og eksakt utdata fra `escapeHtml`. Den ene av dem (signeringsprøven ved opprydding) avdekket en ekte feil: en beskyttet nøkkel som ikke signerer ble brukt på neste lasting selv om den gamle kopien fortsatt virket. Rettet i `reconcileLegacy` (den gamle kopien beholdes og brukes, med melding) og låst av en egen mutant.

| Gruppe | Mutanter | Hva som muteres | Drept |
|---|---|---|---|
| W1-rettelsene tilbakeført | 3 | uten `escapeHtml` på `progress_percent`, uten `Object.hasOwn` for jobbstatus og ikon-oppslag | 3 av 3 |
| `DeviceService` | 7 | formålssammenligning av, challenge slettes ikke, rå challenge i stedet for melding, ukjent formål utstedes, annen enhets challenge, utløpt godtas, personbinding av | 7 av 7 |
| Forbrukerne | 3 | feil formål eller manglende nøkkelavtrykk i `session`, `voice_session`, `enroll` | 3 av 3 |
| Regel E1 | 8 | regelen av, kun i `enforce`, nøkkelløs seed-rad, og hvert av de fem revisjonsfeltene borte | 8 av 8 |
| Tellingen (e) | 3 | ignorerer annen enhets rad, teller egen rotasjon, leser første i stedet for siste hendelse | 3 av 3 |
| Meldingsbyggeren og kontraktene | 10 | domeneskille, rekkefølge, skilletegn, nøkkelavtrykk-reglene, store bokstaver, mellomrom, lukket sett, PEM i stedet for SPKI, `export` i nettleserkilden | 10 av 10 |
| `/devices/challenge` | 3 | manglende formål, ukjente felt, id-lengde | 3 av 3 |
| CSP | 10 | jokertegn, standardport, port over 65535, kun `ws://`, egen vert borte, tomt element, `Host`-header ignorert, konfigurerte verter ignorert | 10 av 10 |
| Nøkkellageret (F4-4) | 15 | nøkkelen lages eller flyttes eksporterbar, ingen signeringsprøve eller sammenligning av den lagrede nøkkelen før sletting (og ingen prøve ved opprydding), den gamle oppføringen slettes aldri, en annen nøkkel regnes ikke som konflikt, den rå challengen signeres, formålet sendes eller valideres ikke, to faner lager hver sin nøkkel, samtidige kall deler ikke ett oppslag, ingen reserve til den gamle nøkkelen uten IndexedDB, reservemeldingen vises ikke, en beskyttet nøkkel som ikke signerer brukes likevel | 15 av 15 |
| Sider og Swift | 5 | talesiden ber om `session`, dashbord uten delt skript, Swift: linjerekkefølge, formål ikke sendt, rå challenge | 5 av 5 |
| `control.html` | 2 | auto-innrulling før initialisering, billetten blir stående i adresselinjen | 2 av 2 |
| W1 i sidene | 6 | `escapeHtml` uten apostrof, `renderRich` uten koding først, transkripsjon og jobbtittel uten koding, tabelloppslag uten `Object.hasOwn` | 6 av 6 |
| Skanneren i vakten | 3 | ser ikke høyresiden av `||`, regner alle parametere som trygge, ser ikke `.map(...).join()` | 3 av 3 |

**Fiksrunde 1: 159 egne mutanter drept, 3 begrunnet ekvivalente.** Samme metode (én endring mot selve regelen, egen harness som skriver originalinnholdet tilbake byte for byte, `--bail=1`). Funksjonserstatteren i `renderStaticPage` (`() => deviceKeyScripts()` i stedet for en streng) er nå prøvd: en streng-erstatter og en fjernet vokter blir begge drept av `secfix2-static-page-failmode.test.ts`. (Første runde hadde bare forklart at de to formene er likeverdige med dagens skript; funksjonsformen er et forsvar mot at et fremtidig skript får en `$&`-sekvens, og det er nå låst.)

| Gruppe | Mutanter | Hva som muteres | Drept |
|---|---|---|---|
| E1 på eksisterende rader (F1) | 18 | regelen av, en nøkkelløs rad unntatt, kun i `enforce`, regelnavn og avslagsgrunn, revisjonsfeltene, `would_deny` ikke videreført, kun enhetens egen rad avslås, eller kun andre enheters rader (det gamle unntaket for egen rad gjenopprettet; også mot ekte Chromium), eldre tilganger tilbakekalles ikke, ruten gir 400 i stedet for 403, og klientens tekst ved avslag (fire former) | 18 av 18 |
| Statisk side (F2) | 11 | gammel rekkefølge (`writeHead(200)` før rendering), vokteren borte eller uten en av grenene (`</script`, `<!--`, store og små bokstaver) eller uten en av de to kildene, mellomlagring før vokteren, streng-erstatter i stedet for funksjon, nonce kun på det første `script`- eller `style`-elementet | 11 av 11 |
| Kanonisk nøkkeltekst (F3) | 13 | kontrolltegn, topptekst og bunntekst, base64-kontroll, lengdegrense, kontrollen av ekstra byte, tilbakekallingsoppslag og ledger kun mot én skrivemåte, raden lagres med rå tekst, revisjon og avslag med avtrykk av den rå teksten, den løse lesingen av eldre rader | 13 av 13 |
| `JARVIS_VOICE_GATEWAY_HOSTS` (F4) | 13 | hakeparentesregelen borte eller uten årsak, lengdegrensen for `Host`-headeren, portmønster og portgrense, ledende null, kolon uten port, vertsnavnets lengde (253), `main.ts` logger ikke årsaken, hakeparenteser godtas i vertsnavnet | 13 av 13 |
| Skanneren i vakten (F6) | 42 | nye tilordningsformer (`\|\|=`, `??=`, `&&=`), statiske strenger (`+`, malstreng, betinget, `const`), `parseFromString`, `execCommand`, destrukturering og `for`-tilordning rett inn i et innsettingspunkt (mål, standardverdi, spredning, rest), listemutasjon (`push`, `unshift`, `splice`, `fill`, `concat`, indeks), syklusvern, `setAttribute("srcdoc")` | 42 av 42 |
| Challenge-registeret (F7) | 12 | levetiden (skala, fortegn, grensen `<` mot `<=`), tak per enhet (en for mye eller for lite, fjernet, den nyeste fortrenges i stedet for den eldste), globalt tak (en for mye eller for lite, fjernet), utløpte ryddes aldri, et utløpt bevis godtas, opptellingen per enhet teller alle enheter | 12 av 12 |
| Uavhengig matrise (F7) | 24 | revisjon ved ugyldig bevis (borte, feil årsak), `would_deny` (aldri skrevet, nullstilt i `observe`, ikke videresendt, uten nyttelast), `insert_only`, modusetikett i avslaget, E1 (nøkkelløs rad, egen rad, forrige og forsøkt avtrykk, regelnavn), personbindingen i hver av de tre forbrukerne, og `verifyChallenge` (melding som ikke kan bygges, rå challenge, begge formater, bindingsvakt, engangsbruk, enhetsbinding, formålssammenligning) | 24 av 24 |
| Rute og nøkkellager (F7) | 14 | selvtest før lagring ved flytting, eksportert objekt og lagringsnøkler ikke frosset, `unsafe-inline` i `script-src` eller `style-src` (to testfiler), globalt tak gir 503 i stedet for 429, ekstra felt, ukjent formål og for lang enhets-id i challenge-kroppen, vertsetikett med uvanlige tegn, sidens egen vert utelatt, `Host` uten validering, nonce kun på første script, funksjonserstatteren | 14 av 14 |
| Sidenes formål (F7/F8) | 12 | dashbord, talesiden, chatten og kontrollsenteret ber om feil eller ikke noe formål, kommandoskallet får nøkkelskriptet, hver av de fire sidene mister plassholderen, talesiden sender ikke eller sender feil bevis i start-meldingen | 12 av 12 |

De tre begrunnede ekvivalente mutantene (kjørt mot alle relaterte tester og overlevde alle): (1) avtrykkslisten ved tilbakekalling uten fjerning av duplikater (listen går til et oppslag og til en `INSERT … ON CONFLICT DO NOTHING`, så et duplikat gir samme resultat); (2) den lagrede formålssjekken i `verifyChallenge` fjernet (meldingsbyggeren avviser et ugyldig formål og `verifyChallenge` feiler lukket, så resultatet er det samme); (3) `label`-linjen for en eksisterende rad (død kode etter E1: bevis-veien skriver aldri en eksisterende rad). Den opprinnelige IPv6-mutanten i vertsparseren (H04 i gjennomgangen) er gjenstandsløs: IPv6-uttrykket er fjernet i F4.

## 13. Kjente begrensninger, `DEFERRED`/`PARTIAL` og `NOT VERIFIED`

* **`DEFERRED` W2:** binding av talebeviset til mottaker er ikke bygget og følger en egen pakke. CSP-låsen (§6) er beskyttelsen som gjelder inntil videre.
* **Flyttet:** F1-2 (step-up for en annen sti) hører til SECFIX6 og er ikke bygget her.
* **`PARTIAL`:** sammendraget i kontrollsenteret «Autoritet» (`apps/api/src/control-center/authority.ts`) teller fortsatt kun `legacy_label`-rader; det utvidede tallet (§4 pkt 5) vises i `POST /infra/status`. Raden «Rest av regel R-B» i WPS1-runbooken (§11, rad 6) er lukket for re-nøklingsveien av denne pakken og er markert slik der (fiksrunde 1).
* **`DEFERRED` (støtteindeks):** tellingen (§4 pkt 5) har ingen egen støtteindeks. En indeks krever en migrasjon, og denne pakken har ingen migrasjon.
* **`DEFERRED` (innrullingsbevisets innhold):** meldingen ved innrulling binder formål, challenge og den nye nøkkelens avtrykk, men ikke mål-`device_id`, person eller tenant i selve meldingen. Personen og tenanten avgjøres av serveren ved verifiseringen, og en eksisterende rad krever uansett eierens billett (regel E1). En melding som også binder dem er en egen versjon av meldingsformatet (v2) og er ikke bygget her.
* **`PARTIAL` (telling og eldre rader):** tellingen (§4 pkt 5) teller ikke rader der enheten selv var vitnet i sin siste `device.enrolled`-hendelse. Med regel E1 kan slike rader ikke lenger oppstå, men rader som ble re-nøklet av enheten selv FØR denne pakken (tidligere versjoner tillot det) telles ikke. Vil du være konservativ: rull de aktuelle enhetene inn på nytt med billett (§9 pkt 5) før `enforce`.
* **Billettveien er uendret:** en billett uten `--device` gjelder personen (eierens bærer-token), ikke én rad, og kan brukes mot enhver rad hos personen; bind den til én rad med `--device <id>` når du vet hvilken (§9 pkt 5). `ops/nas/enroll-device.sh` utsteder billetter uten `--device`. Billetten er eierens egen engangsmyndighet og er ikke strammet inn her. Eierpunkt: om en billett uten `--device` fortsatt skal kunne re-nøkle en eksisterende rad er ikke avgjort her (standarden er ja).
* **`NOT VERIFIED`:** hele rekken er ikke kjørt på NAS. Swift-porten er ikke kompilert eller kjørt (kun låst mot testvektorene og en statisk vakt). Nettlesere utenom Chromium (Safari/WebKit, Firefox) er ikke prøvd for lagring av en ikke-eksporterbar Ed25519-`CryptoKey` i IndexedDB, og det er ikke kontrollert mot nettleserleverandørenes dokumentasjon. Hva `Host`-headeren er bak Tailscale Serve eller en annen proxy er ikke kontrollert. Oppførselen til en eldre `api` mot det nye `purpose`-feltet er ikke prøvd.
* **Omfang for W1:** rettelsene er gjort der vakten fant ukodede innsettinger (dashbord og forside); vakten (§7) dekker alle sidene i `apps/web` og feller en ny.
