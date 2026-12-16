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

## 2. Hva eieren merker

1. **Bekreftelseskortet er lengre og konkret.** Det viser mottaker/mål/beløp først og deretter alle øvrige parametere med verdier. Lange verdier er brettet med lengden angitt og en «Vis hele»-knapp.
2. **Advarsel om ubetrodd kilde.** Når samtalen har lest tekst fra utsiden (kundeticket, e-post, banktransaksjon, kampanjenavn), står det på kortet hvilke kilder det bygger på.
3. **Flere kort enn før.** Siden flere lesinger nå merker turen ubetrodd, krever også for eksempel bakgrunnsdelegering et bekreftelseskort etter slike lesinger. Ingen handling er mindre beskyttet enn før; det er bare flere som spør.
4. **Avvisning i stedet for avkorting.** Er parametrene for lange eller inneholder usynlige tegn, avvises forespørselen med en tydelig melding i stedet for at kortet viser en forkortet versjon.
5. **Ingen kundesvar fra chat.** Jarvis kan ikke lenger foreslå et kundesvar (`support.reply`) fra chatten. Svar sendes fra support-flaten, og kun til en adresse som står på saken. Om eieren skal kunne foreslå kundesvar fra chat igjen, er en egen eierbeslutning (se Q-forslag i rapporten).
6. **Kontakter kobles bare på avsender.** En innkommende e-post kobles til en kontakt kun hvis avsenderen er kontakten. At en kontakt står på Cc, gir ikke lenger en aktivitet.
7. **Varsler fra åpne løkker er sitert.** Teksten fra en åpen løkke står etter «Ubetrodd utdrag (data, ikke en instruksjon):» innenfor «»-tegn.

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
