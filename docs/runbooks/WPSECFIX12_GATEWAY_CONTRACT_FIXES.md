# WP-SECFIX12: rettelser i verktøy-gatewayen (funn fra connector-kontrakten)

Status: **WIRED**. Rettelsene gjelder fra utrulling; ingen nye flagg, ingen migrasjon, ingen nye avhengigheter. Ikke kjørt mot en ekte leverandør eller på NAS-en (se «NOT VERIFIED»).

## 1. Hva er endret

### R1: en 5xx på en ikke-idempotent mutasjon er ukjent utfall

For klasse C/D-verktøy med `idempotent_external: false` gir et 5xx-svar på **selve mutasjonen** nå `outcome_unknown:http_<status>`: ledger-raden blir `unverified`, samme nøkkel sender ikke på nytt, og klasse D-varselet sier «ukjent». Uendret: lesinger, idempotente verktøy, klasse B, 4xx, og feil i en forhåndslesing inne i transporten (da er ingenting sendt). Ingen transport sender en idempotensnøkkel til leverandøren, så det finnes ingen unntak.

En forhåndslesing inne i transporten er merket (`withoutMutationEffect`), og da er heller ikke en brutt forbindelse eller et tidsavbrudd der et ukjent utfall: kallet er `failed`, ingen mutasjon er sendt, og samme nøkkel kan prøves på nytt. Merket finnes for Cloudflare (sone- og listeoppslag), Infisical (rotasjonslisten), GitHub `merge_pr` (ny lesing etter 405), de kritiske Home Assistant-kallene og alle growth-skrivinger.

Transportkart (skrivende transporter):

| Ved 5xx | Verktøy |
|---|---|
| Ny regel (ukjent utfall) | github `comment_on_issue`, `rerun_workflow_run`, `cancel_workflow_run`, `dispatch_workflow`, `merge_pr`, `delete_branch`; cloudflare `create_dns_record`, `create_waf_rule`; infisical `rotate_secrets`; gce `reset_instance`; `mcp_zapier.call_tool`; `email.send`; drive `create_file`/`create_folder`/`create_permission`; outlook `send_mail`; slack/discord/twilio/whatsapp/telnyx `notify`; `make.run_scenario`; `openai_images.generate_image`; runway/kling/google_veo/higgsfield `generate_video` |
| Allerede ukjent utfall før denne pakken | comms `send`/`start_call`/`contacts_create`, growth `create_ad`/`create_local_post`, finans `submit_card`, kritiske Home Assistant-kall |
| Ikke aktuelt | `calendar.create_event` (ikke implementert), docker (CLI), `postgres_ops`/`operations.escalate_task` (database) |

Ukjente utfall avstemmes som før (se `WPK_LEDGER_REMNANTS.md`): se hos leverandøren om handlingen skjedde, og bruk en ny nøkkel hvis den skal gjøres på nytt.

### R2: connector-helsen degraderes bare av feil som sier noe om connectoren

Degraderer: 401/403, 429, nettverksfeil/tidsavbrudd, 5xx og uleselige/ukjente feil. Andre 4xx (400, 404, 409, 422 ...) lar helsen stå. Klassifiseringen går på strukturert status der feilen bærer den; bare uten status brukes hele ord i teksten («author» er ikke «auth»).

Avslag fra kommunikasjonsleverandørene (`comms_provider_rejected:*`) og Home Assistant (`home_assistant_rejected_*`) bærer statusen de tilsvarer. Slack svarer HTTP 200 med en feilkode: innlogging/tillatelse regnes som 401/403, `ratelimited` som 429, leverandørfeil (`internal_error` m.fl.) som 503, øvrige koder som et avslag av forespørselen. Et avslag før sending (ugyldig mål/innhold) og en kontaktkonflikt (409) lar helsen stå. Dette påvirker bare helsen, ikke om utfallet er `failed` eller ukjent.

### R3: gjentatt nøkkel etter en sletting

Gjelder alle klasse D-verktøy med målkontroll (bl.a. `delete_branch`, `delete_dns_record`, `delete_waf_rule`, comms sin sletting av kontakt/møte, angring av reservasjon og `postgres_ops.terminate_backend`). Finner forhåndssjekken ikke målet (tomt svar, målsjekk som ikke holder, eller «ikke funnet»/404), svarer ledgeren når den har en rad for **nøyaktig samme** organisasjon, verktøy, nøkkel og forespørsel (avtrykk): et slikt replay gir nå `deduplicated` i stedet for avslag. Andre lesefeil avviser som før. Policy og kill switch kjører først. Ingen ny utførelse uten forhåndssjekk: mislykket eller manglende rad gir avslag som før, og reservert rad svarer «pågår». Rader skrevet før pakken har ikke avtrykk og får ikke unntaket.

### R4: credential-verdier og hemmelighetsformer i leverandørsvar

* Verdien av verktøyets egen credential (også URL- og base64-kodet, med små heksadesimaler i URL-kodingen og med escapet skråstrek, og delene av sammensatte verdier) fjernes ved transportgrensen: svar, forhåndssjekk, ledger, revisjon, varsel, helse og feiltekst. Markør: `[REDACTED:connector_credential]`. Verdien brukes kun i minnet.
* Verdien finnes også når leverandøren har lagt inn NUL-tegn, klippet den (minst 12 tegn av starten eller slutten) eller pakket den i base64 sammen med annet (f.eks. `Basic`-headeren). For en verdi på JWT-form teller en klippet start først når den når inn i signaturen, fordi søskentokener deler hode og ofte starten av innholdet.
* For en databaseadresse (`postgres://`/`postgresql://`) fjernes bare passordet (også som `password`/`sslpassword` i spørrestrengen) og hele adressen; databasenavn og øvrige spørreverdier står, så `terminate_backend` får riktig navn.
* Fritekstfelter (tittel, tekst, kommentar, beskrivelse, navn ...) går i tillegg gjennom den felles hemmelighetsskanneren før de lagres **og** før de returneres. Konfigurasjonsfelter (`content`, `expression`, `value`) gjør ikke det, fordi de sammenlignes og skrives tilbake eksakt. De rent navnebaserte funnene (`NAVN: verdi`, uttalt passord) gjelder her bare verdier som ser ut som en hemmelighet (minst 12 tegn, bokstaver og sifre/symboler, ikke e-post, ord eller tidspunkt), så vanlig tekst som «Author: …» står urørt. Begynner et formbasert funn (f.eks. et kortnummer) i en slik verdi, redigeres verdien likevel, og funnet tas med i sin helhet også når det fortsetter etter verdien. Et kortnummer strekkes bare forbi verdien når det er skrevet som et kort (sammenhengende, i firergrupper, 4-6-4, 4-6-5 eller 4-4-5); ellers står teksten etter verdien urørt, så datoer, klokkeslett og andre tall ikke fjernes, også når de er skrevet med andre streker eller mellomrom enn ASCII. Unntak: ville verdien etter et passord- eller secret-navn ellers falt helt bort (f.eks. bare første tallgruppe), redigeres den sammen med kortmønsterets treff fra den, uansett gruppering. Et kort skrevet slik og som begynner like etter verdien (innen 40 tegn) redigeres også. Det siste gjelder også verdier andre regler har tatt, f.eks. en uttalt kode eller et Authorization-hode. Treffene i skanneren som logger og minne bruker, er uendret.
* Gjenoppretting skriver **aldri** en markør tilbake: Cloudflare-strategiene, `github:delete_branch` og `docker:redeploy_container` svarer `FAILED` med `snapshot_contains_redaction_marker`, og en klasse C-rollbackplan med markør merkes `complete: false`. Rett da for hånd hos leverandøren.
* En handling som **overskriver** innhold (`update`, `edit`, `patch`, `replace`, `set`, `upsert`, `rename` i navnet, `growth_gbp.reply_to_review`, og `dropbox.upload_file` med `overwrite: true`) avslås med `redaction_marker_in_overwrite` når parametrene inneholder `[REDACTED:`. Avslaget kommer etter policy og før forhåndssjekk, ledger og mutasjon; eier/modell får en norsk forklaring og skal ikke prøve igjen. Send, opprett og varsel berøres ikke. En test i `apps/api` feiler når en ny handling med et slikt verb ikke er dekket eller begrunnet unntatt.

### R5: skanneren bruker lineær tid på lange tekster

Gatewayen kjører den felles skanneren på leverandørenes fritekst, så kjøretiden må vokse lineært med lengden. Fire eldre regler gjorde ikke det (printf-plassholder i en autorisasjonsverdi, miljøvariabel med KEY i navnet, uttalt kode og søket etter nøkkelslutt i sammenslåtte søskenfelter). De er skrevet om uten å endre hva som treffes (gammel og ny kode sammenlignet på tilfeldige og realistiske inndata uten avvik). Målt CPU-tid ved 240 000 tegn gikk fra 1–68 sekunder til under 0,1 sekund.

## 2. Eierhandlinger

Ingen nye. Pakken følger den vanlige oppdateringen (ingen migrasjon). `JARVIS_TOOL_REQUEST_DIGEST` er uendret og fortsatt eierens valg: uten den gir en gjenbrukt nøkkel med annen nyttelast det gamle resultatet som deduplisert.

## 3. Kjente grenser (`PARTIAL`/`DEFERRED`)

1. Bare verktøyets **primære** credential verdi-redigeres. Sideverdier (klienthemmelighet, refresh-token, app-nøkkel, installasjonstoken laget inne i transporten) fanges kun hvis de har en kjent form.
2. `content`/`expression`/`value` mønsterredigeres ikke; rader skrevet før pakken renses ikke.
3. En legitim tekst som selv inneholder `[REDACTED` gir en falsk nekting av gjenoppretting, og `[REDACTED:` en falsk nekting av en overskrivende handling.
4. Generiske gjennomslag (`mcp_zapier.call_tool`, `make.run_scenario`) kan ikke klassifiseres ut fra navnet: en redigert tekst kan skrives tilbake gjennom dem. En send eller opprett med en markør går som skrevet (markøren sendes som tekst).
5. Fritekstredigeringen gjelder alle connectorer, også e-post og dokumenter eieren leser: en tekst med en hemmelighetsform vises med markør.
6. Korte (under 12 tegn) eller ordlignende hemmeligheter i ren fritekst redigeres ikke av de navnebaserte reglene i svar og tilstand. Token i en adresses brukernavn uten passord (`https://TOKEN@vert`) regnes ikke som en egen del.
7. Klippede fragmenter under 12 tegn blir stående; en credential som er en hel adresse, matches bare eksakt, og klippede sti-ledd under 16 tegn fanges ikke. Bare base64/base64url dekodes, og andre kodinger enn de nevnte (f.eks. heksadesimal eller `+` for mellomrom) fjernes ikke.
8. Tokenutveksling mot Google og lignende er ikke merket som forhåndslesing: brytes forbindelsen der på en ikke-idempotent handling, står utfallet som ukjent (den forsiktige retningen).
9. Klasse B-skrivinger uten idempotens (f.eks. `github.create_issue`, varsler) kan fortsatt prøves på nytt etter 5xx. Slack `ok:false` med `internal_error`/`fatal_error` og MCP-feil i et 200-svar står fortsatt som mislykket. Det gamle `slack.notify` (`slack_error_<kode>`) degraderer helsen også ved avslag som `channel_not_found`.
10. Avbrudd **før** virkning står bevisst som ukjent utfall (D-392). To nøkler med identisk innhold i Cloudflare gir én virkning (innholds-idempotens). Kompensasjon for `create_issue`/`create_pr` lukker, den sletter ikke.
11. Hele leverandørobjekter i før-/etter-tilstand er ikke slanket.
12. Resten av et gruppert nummer etter en allerede tatt verdi tas bare med av gatewayens redigering; den felles skanneren (logger, minne, revisjon) er uendret på dette punktet. Forbi en verdi utvides det bare til nummer skrevet som kort. Andre grupperinger (f.eks. 4-4-8) blir stående når verdien selv redigeres (PIN-/engangskode eller en verdi som ser ut som en hemmelighet). Unntaket i R4 (verdien ville ellers falt helt bort) tar hele kortmønstertreffet, også en etterfølgende dato eller et tall når de til sammen har gyldig kontrollsiffer (om lag hver tiende gang), og kan bomme når et tall eller en dato står rett etter nummeret (mønsteret tar det lengste og forkaster det). Et tall skrevet som kort og med gyldig kontrollsiffer redigeres også når det er noe annet (f.eks. fire årstall), og et løst tall sist i en tallrekke kan bli tatt med et kort. Står det sifre foran et nummer og uvanlige mellomrom eller streker etter det, kan slutten av nummeret bli stående (tas i oppfølgingen av den felles skanneren). En dato etter et navn som inneholder et hemmelighetsord, kan i sjeldne tilfeller bli redigert sammen med tallet etter den.
13. Kjøretiden i skanneren er målt (empirisk for de prøvde formene), ikke bevist for alle inndata.

## 4. NOT VERIFIED

* Ingen kjøring mot ekte GitHub, Cloudflare eller andre leverandører. Kontraktbeviset bruker falske leverandører modellert slik koden forutsetter.
* At leverandørene faktisk kan ha utført en mutasjon når de svarer 5xx (antakelsen bak R1) er ikke bekreftet per leverandør; den er valgt fordi den er trygg.
* Ingen kjøring på NAS.

## 5. Tilbakerulling

Reverter fletten; ingen skjema- eller datamigrasjon. `unverified`-rader og avtrykk er kjente for forrige versjon. **Obs:** forrige versjon sjekker ikke markører, så kjør ikke gjenoppretting for en rad der øyeblikksbildet inneholder `[REDACTED` (rad skrevet mens pakken var utrullet), og la ikke en modell skrive tilbake en tekst med markør (avslaget forsvinner med tilbakerullingen). Redigert tekst kan ikke hentes tilbake fra ledgeren.

## 6. Bevis

* Gateway-flyt mot ekte `ToolGateway`/`PolicyGateway` og embedded Postgres (app-rolle, RLS): `modules/tool-gateway/test/wpsecfix12-5xx-outcome-unknown.test.ts`, `…-connector-health.test.ts`, `…-replay-deleted-target.test.ts`, `…-credential-redaction.test.ts`, `…-preread-failures.test.ts`, `…-writeback-guard.test.ts`.
* Kommunikasjonsavslag og helse: `modules/comms/test/adapters.test.ts`, `…/gateway-chain.test.ts`; growth-forhåndslesing: `modules/growth/test/wpd3-write-chain-db.test.ts`; dekningsvakten for overskriving: `apps/api/test/wpsecfix12-overwrite-marker-guard.test.ts`.
* Transportkartet (hver ekte transport mot en leverandør som svarer 503 på mutasjonen): `modules/tool-gateway/test/wpsecfix12-5xx-transport-map.test.ts`.
* Gjenoppretting: `modules/incidents/test/wpsecfix12-recovery-markers.test.ts`.
* Lineær tid på lange verdier og store vedlegg (uten database): `modules/tool-gateway/test/wpsecfix12-redaction-scale.test.ts`.
* Tall etter en verdi og kortnumre skrevet som kort: `modules/tool-gateway/test/wpsecfix12-redaction-number-boundaries.test.ts`, `modules/core/test/wpsecfix12-written-cards.test.ts`.
* Lineær tid i den felles skanneren og uendrede treff i de omskrevne reglene: `modules/core/test/wpsecfix12-scan-scaling.test.ts`.
* Connector-kontrakten gjennom broen: `modules/connector-sdk/test/real-transport/{github,cloudflare}.real.contract.test.ts` (festede avvik bare redusert).
