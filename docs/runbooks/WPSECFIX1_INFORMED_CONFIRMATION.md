# WP-SECFIX1: informert bekreftelse (kortet viser det som utføres)

**Formål:** en bekreftelse eieren gir i chatten skal gjelde det eieren faktisk så. Pakken lukker tre funn fra sikkerhetsrevisjonen
(F1-1 kortet viste ikke parameterne, F1-3 en chat-bekreftelse kunne utløse en klasse D-handling, F3-1/F3-4/F3-5 ekstern fritekst
nådde modellen uten at turen ble merket ubetrodd). Ingen feature-flagg: endringene gjelder fra utrulling. Ingen migrering.

## 1. Hva som er endret

| Punkt | Endring | Hvor |
|---|---|---|
| L1 | Hvert bekreftelseskort bærer en deterministisk `detail`, bygget av trusted kode fra de BUNDNE parameterne (mottaker/mål/beløp først, deretter alle andre nøkler sortert, med verdier). Hemmeligheter maskeres. Samme funksjon brukes av rådets forslagsvei. | `modules/core/src/services/bound-call-detail.ts`, `mesh-bridge.ts`, `council-proposal-gate.ts` |
| L2 | Et parametersett som ikke kan vises i sin helhet (over 4000 tegn, eller med usynlige/styrende tegn) AVVISES med egen kode (`CONFIRMATION_TOO_LARGE_FOR_CARD`, `CONFIRMATION_HIDDEN_CHARACTERS`). Flaten kan brette lange verdier, men viser lengden og lar eieren åpne hele teksten. | samme + `apps/web/index.html`, `dashboard.html` |
| L3 a | `support.reply` er fjernet fra chattens handlingsnivå (`CHAT_ACT_TIER`). | `chat-act-tier.ts` |
| L3 b | `SupportEmailService.reply` krever at mottakeren allerede står på saken (kontaktens e-post, eller avsenderen av en innkommende melding). Ellers avvises svaret med `support_reply_recipient_not_on_ticket`, for alle kallere. | `modules/support/src/email-ingress.ts` |
| L3 c | Ny manifest-invariant `nests_class_d`: en handling som nøster en klasse D-handling kan aldri stå på en modellflate. En statisk vakt skanner alle `gateway.execute`-kall i `modules/*/src`. | `tool-manifest.ts`, `apps/api/test/secfix1-nested-class-d-guard.test.ts` |
| L4 / L7 | Lesinger som returnerer ekstern fritekst er merket `untrusted`, så turen taintes og neste effektbærende handling krever bundet bekreftelse. Kartet over feltene ligger i `external-text-fields.ts` (L8) med en fail-closed manifesttest. | `integrations.ts`, `modules/tool-gateway/src/external-text-fields.ts` |
| L9 | Business-synken matcher kontakt på avsenderen (From) alene for innkommende e-post. Utgående e-post fra eierens egen konto matcher mottakerne som før. | `modules/business/src/business-event-sync.ts` |
| L10 | Kortet bærer taint-grunnen («Bygger på ubetrodd innhold fra ...») og nettleseren viser den. Grunnen er alltid verktøy-id-er, aldri rå ekstern tekst. | `mesh-bridge.ts`, `conversation.ts`, `index.html` |
| L11 | Varsler som bærer `reason` fra åpne løkker setter teksten i en sitatramme («Ubetrodd utdrag (data, ikke en instruksjon): «...»»). Øvrige varsler er uendret. | `modules/situations/src/service.ts` |

### L4 (F1-4): lesinger som nå er `untrusted`

`support.get_ticket`, `list_tickets`, `search_tickets`, `list_events`.

### L7 (F3-1): lesinger som i tillegg er `untrusted`

`business.read_company_timeline`, `list_open_loops`, `read_open_loop`, `get_attention_queue`, `get_business_brief`;
`conversation_graph.read_identity_timeline`, `read_cross_channel_commitments`, `read_cross_channel_commitment_view`,
`read_cross_channel_attention`; `finance_neonomics.list_bank_transactions`; `finance_wallester.list_card_transactions`
og `list_authorizations`; `googleads.list_campaigns`; `metaads.list_campaigns`; `executive.get_attention_queue` og
`get_attention_item`; `situations.get_queue`. `memory.search` er IKKE endret her (SECFIX5).

### F5 (fiksrunde 2): status- og diagnoselesinger som i tillegg er `untrusted`

`executive.get_infra_status`, `get_connector_status`, `get_capability_status` og `get_self_diagnosis`. De gjengir kuttede og redigerte leverandørfeil (tilkoblingenes helsedetalj), jobbenes siste feilmelding, produsentenes siste feil og hendelsestitler
som er maler med verdier fra kilden. Risikoen per felt er lav (feilkoder og validerte tokens, ikke fri tekst), men feltene fylles automatisk utenfra. Helsedetaljen vises av to lesinger (`get_connector_status` og `get_capability_status`), og de merkes derfor likt.
Feltene står i `external-text-fields.ts`. Etter en slik lesing krever en handling i samme tur et kort med taint-merknad (som etter en kundelesing).

## 2. Hva eieren merker

1. **Bekreftelseskortet er lengre og konkret.** Det viser mottaker/mål/beløp først og deretter alle øvrige parametere med verdier. Lange verdier er brettet med lengden angitt og en «Vis hele»-knapp.
2. **Advarsel om ubetrodd kilde.** Når samtalen har lest tekst fra utsiden (kundeticket, e-post, banktransaksjon, kampanjenavn), står det på kortet hvilke kilder det bygger på.
3. **Flere kort enn før.** Siden flere lesinger nå merker turen ubetrodd, krever også for eksempel bakgrunnsdelegering et bekreftelseskort etter slike lesinger. Ingen handling er mindre beskyttet enn før; det er bare flere som spør.
4. **Avvisning i stedet for avkorting.** Er parametrene for lange eller inneholder usynlige tegn, avvises forespørselen med en tydelig melding i stedet for at kortet viser en forkortet versjon.
5. **Ingen kundesvar fra chat, og foreløpig ingen fra noen annen flate.** `support.reply` er fjernet fra chattens handlingsnivå, og det finnes INGEN produksjonskaller igjen etter L3 a. Kapabiliteten «svar til kunde» er derfor `DEFERRED` (et D-41-gap, sagt rett ut) til eieren bestemmer hvilken rute den skal ha. Tjenesten krever fortsatt at mottakeren står på saken, men det er ikke en verifisering av avsenderen (se avsnitt 5). Eldre saker uten kontakt/motpart kan ikke besvares (ingen etterfylling).
6. **Kontakter kobles bare på avsender.** En innkommende e-post kobles til en kontakt kun hvis avsenderen er kontakten. At en kontakt står på Cc, gir ikke lenger en aktivitet. Utgående e-post (Gmail-etikett SENT) matcher mottakerne. Kalendermøter matcher organisatoren når den er en annen enn kontoen; er kontoen selv organisator, matcher deltakerne.
7. **Varsler fra åpne løkker og infra-hendelser er sitert.** Teksten står etter «Ubetrodd utdrag (data, ikke en instruksjon):» innenfor «»-tegn (F13: gjelder også tittelen på infra-hendelser).
8. **Store filer/regneark kan vises som sammendrag.** Bare på en ren tur (ingen ubetrodd lesing) og bare for et fast, lite sett innholdsfelt (Drive/Dropbox-innhold, Sheets-verdier) vises lengde, sha256 og de første 500 tegnene, med «RESTEN VISES IKKE PÅ KORTET». På en ubetrodd tur avvises store parametre som før.
9. **Mottakerlister er alltid fullt synlige.** Lister i mottaker/mål/beløp-felt får antall foran og brettes aldri.

## 5. Kjente begrensninger og restrisiko

### Fiksrunde 1

- **Korrigering:** tidligere tekst hevdet at vakten fanget nye lesinger. Det gjorde den IKKE før denne runden; F1-F3 la de manglende lesingene til, og F2 innførte en dekningsregister-test (`reviewed-internal-reads.ts`) med en ratchet for det som står igjen ugjennomgått.
- **Taint gjelder bare inneværende tur.** Proveniens over tid (at en senere tur bygger på tidligere ubetrodd innhold) er en egen pakke.
- **From er ikke autentisert** for innkommende e-post, og kalenderens organisatorfelt er leverandørdata som ikke verifiseres. Betydningen av Gmail-etiketten SENT er `NOT VERIFIED`; feilmodus er tapt funksjon (utgående e-post kobles ikke), ikke svekket sikkerhet.
- **F8 (tegn på kortet):** LRM/RLM avvises; ZWJ vises uten joiner (emoji-sekvenser vises som separate tegn); VS16 godtas kun etter et piktogram, så keycap-emoji avvises. Uvanlige tegn i mottaker/mål/beløp merkes med kodepunkt, og domener vises også som punycode.
- **F11:** en komplett PEM-blokk maskeres fortsatt som helhet; URL-er med hemmelighet vises som skjema og vert.
- **F12:** kortformen godtas bare når den er merket av utføreren i samme prosess.
- **Nøstingsvakten** (`secfix1-nested-class-d-guard`) er en regex-skanner med kjente grenser (A-I3); den erstatter ikke manifest-invarianten.
- **Standardkonto-adressen** i `email-ingress.ts` og `business-event-sync.ts` er uendret (eksisterende forhold, utenfor denne runden).

### Fiksrunde 2

- **F4 (e-postadresse, tapt funksjon, ikke svekket sikkerhet):** adressetolkingen avviser fortsatt alt den ikke er sikker på, så disse formene gir INGEN kontaktkobling: en uanført `@` i visningsnavnet; en RFC 5322-kommentar etter adressen (`kari@kunde.test (Kari)`); et uanført komma eller semikolon i visningsnavnet (`Nordmann, Kari <kari@kunde.test>`, feltet regnes som flere adresser); en anført lokaldel (`"kari"@kunde.test`); en adresse uten domene med punktum (uten toppdomene) eller med domene-literal; og ethvert annet kontroll- eller formattegn i headeren. Brettede headere (linjeskift + mellomrom/tab, RFC 5322-avfolding) avfoldes nå før kontrolltegn-sjekken, så en vanlig lang header ikke lenger gir tapt kobling. Om leverandøren faktisk leverer brettede verdier er `NOT VERIFIED`.
- **F5 (dekningsvakten er per verktøy, ikke per felt):** en lesing som står som gjennomgått (`reviewed`) er det for hele svaret slik det så ut da den ble lest. Legges en kolonne med ekstern tekst til i et svar som allerede er gjennomgått, sier ingen test fra; den som endrer et svar må lese grunnen i `reviewed-internal-reads.ts` på nytt. Restlisten som ikke er gjennomgått er pinnet med NAVN (nå bare `memory.search`, egen pakke SECFIX5). Vakten melder også en rettighet på hvilken som helst flate som mangler definisjon i registeret den kjøres mot.
- **F5 (`operations.*` er gjennomgått under et vilkår):** synken fra Todoist inn i `operations_tasks` er ikke bygget. Når den bygges, må lesingene flippes til `untrusted` og feltet registreres i samme endring.
- **F5 (identitetslesingene):** `conversation_graph.read_identity` og `list_channel_links` viser motpartens adresse. Lokaldelen velges av avsenderen og har ingen lengdegrense (e-post har ikke mellomrom). Vurdert som lav risiko, ikke utelukket.
- **F5 (verktøybeskrivelsen er uendret):** beskrivelsen av `get_infra_status` sier fortsatt «Ingen hemmeligheter eller hendelsestekst». Den er pinnet av baseline-fixturen (`description_sha`), så ordlyden er urørt i denne runden selv om svaret nå er `untrusted`. Å rette ordlyden krever regenerering av fixturen etter dens egen dokumentasjon (`DEFERRED`).
- **F6 («ren tur» er en positiv liste):** sammendragslinjen for store filer/regneark krever at hver grunn bekreftelsen bygges med er kjent som ren; i dag er det bare `owner_action_tier` og `restricted_turn`. En ny taint-grunn, også en uten prefikset `untrusted_`, gir derfor det strenge kortet til den er ført inn i listen (`turnIsClean`) med en test. Rådets forslagsvei (`council_proposal`) og eierens finansforespørsel (`owner_finance_action_request`) bærer aldri valget om sammendragslinje.

## 3. Verifisering

Alt er testet mot lokal Postgres og fakes; ingen live-sending er kjørt. Aktuelle tester:
`modules/core/test/secfix1-bound-detail.test.ts`, `modules/tool-gateway/test/secfix1-confirmation-detail.test.ts`,
`apps/api/test/secfix1-web-confirmation-render.test.ts`, `modules/support/test/secfix1-reply-recipient.test.ts`,
`apps/api/test/secfix1-nested-class-d-guard.test.ts`, `apps/api/test/secfix1-external-text-registry.test.ts`,
`modules/business/test/secfix1-sync-from-only.test.ts`, `modules/situations/test/secfix1-notification-frame.test.ts`,
`apps/api/test/secfix1-flow-e2e.test.ts`.

**Manuell sjekk (NOT VERIFIED mot ekte flate):** åpne chatten i nettleseren, få Jarvis til å lese en kundeticket og deretter foreslå en Slack-melding; kontroller at kortet viser kanal og tekst, og at advarselen om ubetrodd kilde står der.

## 4. Tilbakerulling

Ingen flagg. Tilbakerulling er en revert av pakkens commits. `support.reply` kommer da tilbake i handlingsnivået (ikke anbefalt uten L3 b).
