# WP-PCFIX2: samme vern og tydelige svar når AI-rådet eller en lokal modell ikke er tilgjengelig

**Formål:** en tur der rådet eller den lokale modellen ikke kan brukes skal beholde samme sensitivitetsvern og gi et tydelig norsk svar, aldri et skykall for helse/økonomi. **Ingen nye flagg, ingen migrasjon, ingen nye ruter.** Endringen gjelder fra utrulling.

## 1. Hva som er endret

| Punkt | Endring | Hvor |
|---|---|---|
| Finanslås uten råd | Forslagsveiens `SECRET_RESTRICTED` (D-381) gjelder turen også når rådet hoppes over: taket for automatisk råd er brukt opp, eieren sa «ikke bruk AI-rådet», eller rådet er ikke konfigurert. Utvalget spørres bare når rådet ville kjørt, og bare én gang. Med begrenset-vakten av gjelder låsen bare denne turen. | `apps/api/src/conversation.ts` (`proposalOffer`, `handleScanned`) |
| Ingen lokal modell | En `SECRET_RESTRICTED`-tur ingen lokal modell kan ta, får et norsk svar (`routed: "blocked"`) i stedet for 500, så lenge noe ikke alt er strømmet eller utført. Uten noen modell satt opp: 503 `model_not_configured`. | `conversation.ts` (`RESTRICTED_NO_LOCAL_REPLY`) |
| Ugyldig syntese | Automatisk råd faller gjennom til vanlig samtale (`council_suppressed`, `synthesis_invalid`); bestilt råd får et tydelig svar. | `conversation.ts` (`runCouncil`) |
| Budsjettstopp i rådet | Budsjettmeldingen i stedet for «fikk ingen svar»; beløpet kun til eieren. | `modules/model-gateway/src/council.ts` (`IncompleteCouncilError.budgetStop`), `conversation.ts` (`budgetStopReply`) |
| Logg | Én `council_member_failed`-linje per medlem og runde, med leverandør og skannet, avkortet årsak. | `council.ts` (`warnMemberFailure`) |

Se også `AI_MESH_ACCEPTANCE.md` §10 og `WPN1_RESTRICTED_HISTORY.md` (tabellen over låser).

## 2. Eierhandlinger (NAS)

Ingen påkrevde. Valgfri kontroll (`NOT VERIFIED`):

1. Stopp den lokale modellen og still et helsespørsmål: etter noen feilede forsøk (kretsbryteren) skal svaret være «Dette kan bare besvares av en lokal modell …», ikke en feil. Start modellen igjen etterpå.
2. Med rådsnøkler og et budsjett som er brukt opp: «bruk AI-rådet: …» skal gi budsjettmeldingen.

## 3. Kjente grenser

- En lokal modell som feiler med en vanlig leverandørfeil (før kretsbryteren har tatt den ut) gir fortsatt en feil til kalleren. Turen går aldri til sky.
- En leverandørfeil i selve syntesesteget gir fortsatt en feil (500).
- Kaster forslagsutvalget, settes ingen finanslås fra utvalget (som før); meldingen klassifiseres fortsatt på innholdet.
- Med begrenset-vakten av følger finanslåsen verken med til minneuttrekket eller neste tur (som før).

## 4. NOT VERIFIED

Ekte leverandører, ekte lokal modell (Ollama), ekte NAS. Alt er testet hermetisk.

## 5. Tilbakerulling

Revert av merge-committen. Ingen data eller skjema å rulle tilbake.

## 6. Tester

`apps/api/test/pcfix2-unavailable-model.test.ts`, `modules/model-gateway/test/pcfix2-council-member-failures.test.ts`, og flytsteget i `modules/system/test/flows/core/ch-02.flow.test.ts` (ekte api mot FakeWorld: helsespørsmål med bare skynøkkel).
