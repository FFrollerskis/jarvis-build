# WP-SECFIX12: rettelser i verktøy-gatewayen (funn fra connector-kontrakten)

Status: **WIRED**. Rettelsene gjelder fra utrulling; ingen nye flagg, ingen migrasjon, ingen nye avhengigheter. Ikke kjørt mot en ekte leverandør eller på NAS-en (se «NOT VERIFIED»).

## 1. Hva er endret

### R1: en 5xx på en ikke-idempotent mutasjon er ukjent utfall

For klasse C/D-verktøy med `idempotent_external: false` gir et 5xx-svar på **selve mutasjonen** nå `outcome_unknown:http_<status>`: ledger-raden blir `unverified`, samme nøkkel sender ikke på nytt, og klasse D-varselet sier «ukjent». Uendret: lesinger, idempotente verktøy, klasse B, 4xx, og feil i en forhåndslesing inne i transporten (da er ingenting sendt). Ingen transport sender en idempotensnøkkel til leverandøren, så det finnes ingen unntak.

Transportkart (skrivende transporter):

| Ved 5xx | Verktøy |
|---|---|
| Ny regel (ukjent utfall) | github `comment_on_issue`, `rerun_workflow_run`, `cancel_workflow_run`, `dispatch_workflow`, `merge_pr`, `delete_branch`; cloudflare `create_dns_record`, `create_waf_rule`; infisical `rotate_secrets`; gce `reset_instance`; `mcp_zapier.call_tool`; `email.send`; drive `create_file`/`create_folder`/`create_permission`; outlook `send_mail`; slack/discord/twilio/whatsapp/telnyx `notify`; `make.run_scenario`; `openai_images.generate_image`; runway/kling/google_veo/higgsfield `generate_video` |
| Allerede ukjent utfall før denne pakken | comms `send`/`start_call`/`contacts_create`, growth `create_ad`/`create_local_post`, finans `submit_card`, kritiske Home Assistant-kall |
| Ikke aktuelt | `calendar.create_event` (ikke implementert), docker (CLI), `postgres_ops`/`operations.escalate_task` (database) |

Ukjente utfall avstemmes som før (se `WPK_LEDGER_REMNANTS.md`): se hos leverandøren om handlingen skjedde, og bruk en ny nøkkel hvis den skal gjøres på nytt.

### R2: connector-helsen degraderes bare av feil som sier noe om connectoren

Degraderer: 401/403, 429, nettverksfeil/tidsavbrudd, 5xx og uleselige/ukjente feil. Andre 4xx (404, 409, 422 ...) lar helsen stå. Klassifiseringen går på strukturert status der feilen bærer den; bare uten status brukes hele ord i teksten («author» er ikke «auth»).

### R3: gjentatt nøkkel etter en sletting

Gjelder alle klasse D-verktøy med målkontroll (bl.a. `delete_branch`, `delete_dns_record`, `delete_waf_rule`, comms sin sletting av kontakt/møte, angring av reservasjon og `postgres_ops.terminate_backend`). Finner forhåndssjekken ikke målet (tomt svar, målsjekk som ikke holder, eller «ikke funnet»/404), svarer ledgeren når den har en rad for **nøyaktig samme** organisasjon, verktøy, nøkkel og forespørsel (avtrykk): et slikt replay gir nå `deduplicated` i stedet for avslag. Andre lesefeil avviser som før. Policy og kill switch kjører først. Ingen ny utførelse uten forhåndssjekk: mislykket eller manglende rad gir avslag som før, og reservert rad svarer «pågår». Rader skrevet før pakken har ikke avtrykk og får ikke unntaket.

### R4: credential-verdier og hemmelighetsformer i leverandørsvar

* Verdien av verktøyets egen credential (også URL- og base64-kodet, og delene av sammensatte verdier) fjernes ved transportgrensen: svar, forhåndssjekk, ledger, revisjon, varsel, helse og feiltekst. Markør: `[REDACTED:connector_credential]`. Verdien brukes kun i minnet.
* Fritekstfelter (tittel, tekst, kommentar, beskrivelse, navn ...) går i tillegg gjennom den felles hemmelighetsskanneren før de lagres **og** før de returneres. Konfigurasjonsfelter (`content`, `expression`, `value`) gjør ikke det, fordi de sammenlignes og skrives tilbake eksakt.
* Gjenoppretting skriver **aldri** en markør tilbake: Cloudflare-strategiene, `github:delete_branch` og `docker:redeploy_container` svarer `FAILED` med `snapshot_contains_redaction_marker`, og en klasse C-rollbackplan med markør merkes `complete: false`. Rett da for hånd hos leverandøren.

## 2. Eierhandlinger

Ingen nye. Pakken følger den vanlige oppdateringen (ingen migrasjon). `JARVIS_TOOL_REQUEST_DIGEST` er uendret og fortsatt eierens valg: uten den gir en gjenbrukt nøkkel med annen nyttelast det gamle resultatet som deduplisert.

## 3. Kjente grenser (`PARTIAL`/`DEFERRED`)

1. Bare verktøyets **primære** credential verdi-redigeres. Sideverdier (klienthemmelighet, refresh-token, app-nøkkel, installasjonstoken laget inne i transporten) fanges kun hvis de har en kjent form.
2. `content`/`expression`/`value` mønsterredigeres ikke; rader skrevet før pakken renses ikke.
3. En legitim tekst som selv inneholder `[REDACTED` gir en falsk nekting av gjenoppretting.
4. Leser en modell en redigert tekst og skriver hele teksten tilbake (f.eks. en issue-kropp), følger markøren med. Det er ikke en tilbakerullingsvei.
5. Fritekstredigeringen gjelder alle connectorer, også e-post og dokumenter eieren leser: en tekst med en hemmelighetsform vises med markør.
6. Klasse B-skrivinger uten idempotens (f.eks. `github.create_issue`, varsler) kan fortsatt prøves på nytt etter 5xx. Slack `ok:false` med `internal_error`/`fatal_error` og MCP-feil i et 200-svar står fortsatt som mislykket.
7. Avbrudd **før** virkning står bevisst som ukjent utfall (D-392). To nøkler med identisk innhold i Cloudflare gir én virkning (innholds-idempotens). Kompensasjon for `create_issue`/`create_pr` lukker, den sletter ikke.
8. Hele leverandørobjekter i før-/etter-tilstand er ikke slanket.

## 4. NOT VERIFIED

* Ingen kjøring mot ekte GitHub, Cloudflare eller andre leverandører. Kontraktbeviset bruker falske leverandører modellert slik koden forutsetter.
* At leverandørene faktisk kan ha utført en mutasjon når de svarer 5xx (antakelsen bak R1) er ikke bekreftet per leverandør; den er valgt fordi den er trygg.
* Ingen kjøring på NAS.

## 5. Tilbakerulling

Reverter fletten; ingen skjema- eller datamigrasjon. `unverified`-rader og avtrykk er kjente for forrige versjon. **Obs:** forrige versjon sjekker ikke markører, så kjør ikke gjenoppretting for en rad der øyeblikksbildet inneholder `[REDACTED` (rad skrevet mens pakken var utrullet). Redigert tekst kan ikke hentes tilbake fra ledgeren.

## 6. Bevis

* Gateway-flyt mot ekte `ToolGateway`/`PolicyGateway` og embedded Postgres (app-rolle, RLS): `modules/tool-gateway/test/wpsecfix12-5xx-outcome-unknown.test.ts`, `…-connector-health.test.ts`, `…-replay-deleted-target.test.ts`, `…-credential-redaction.test.ts`.
* Transportkartet (hver ekte transport mot en leverandør som svarer 503 på mutasjonen): `modules/tool-gateway/test/wpsecfix12-5xx-transport-map.test.ts`.
* Gjenoppretting: `modules/incidents/test/wpsecfix12-recovery-markers.test.ts`.
* Connector-kontrakten gjennom broen: `modules/connector-sdk/test/real-transport/{github,cloudflare}.real.contract.test.ts` (festede avvik bare redusert).
