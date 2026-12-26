# WP-PCFIX2: samme vern og tydelige svar når AI-rådet eller en lokal modell ikke er tilgjengelig

**Formål:** en tur der rådet eller den lokale modellen ikke kan brukes skal beholde samme sensitivitetsvern og gi et tydelig norsk svar, aldri et skykall for helse/økonomi. **Ingen nye flagg, ingen migrasjon, ingen nye ruter.** Endringen gjelder fra utrulling.

## 1. Hva som er endret

| Punkt | Endring | Hvor |
|---|---|---|
| Finanslås uten råd | Forslagsveiens `SECRET_RESTRICTED` (D-381) gjelder turen også når rådet hoppes over: taket for automatisk råd er brukt opp, eieren sa «ikke bruk AI-rådet», eller rådet er ikke konfigurert. Utvalget spørres bare når rådet ville kjørt, og bare én gang. Med begrenset-vakten av gjelder låsen bare denne turen. | `apps/api/src/conversation.ts` (`proposalOffer`, `handleScanned`) |
| Ingen lokal modell | En `SECRET_RESTRICTED`-tur ingen lokal modell svarer på (ingen kvalifisert, den lokale feiler: nettfeil, tidsavbrudd, serverfeil, tomt svar, 400 og andre leverandørfeil, før og etter kretsbryteren, eller eierens valgte skymodell er satt på pause, eller pausen ikke kan leses) får et norsk svar (`routed: "blocked"`) i stedet for 500, så lenge turen ikke er avbrutt og tekst ikke alt er strømmet eller et verktøy utført. Uten noen modell satt opp: 503 `model_not_configured`. | `conversation.ts` (`RESTRICTED_NO_LOCAL_REPLY`) |
| Ugyldig eller ubesvart syntese | Automatisk råd faller gjennom til vanlig samtale (`council_suppressed`, `synthesis_invalid`, eller `synthesis_unavailable` når syntesen ikke får svar av noen leverandør); bestilt råd får et tydelig svar. Loggen har kun koder (feilkode, eller leverandør og feiltype), aldri modellens tekst. | `conversation.ts` (`runCouncil`) |
| Utvalgsfeil | Kaster forslagsutvalget, låser finansordene (`financeToolIntent`, samme regel som delegerte jobber) turen likevel. | `conversation.ts` (`proposalOffer`) |
| Leverandørnavn | Et `provider`-felt i et medlems JSON-svar overstyrer ikke lenger systemets navn. | `council.ts` (runde 1 og 3) |
| Budsjettstopp i rådet | Budsjettmeldingen i stedet for «fikk ingen svar»; beløpet kun til eieren. | `modules/model-gateway/src/council.ts` (`IncompleteCouncilError.budgetStop`), `conversation.ts` (`budgetStopReply`) |
| Logg | Én `council_member_failed`-linje per medlem og runde, med leverandør og skannet, avkortet årsak. | `council.ts` (`warnMemberFailure`) |

Se også `AI_MESH_ACCEPTANCE.md` §10 og `WPN1_RESTRICTED_HISTORY.md` (tabellen over låser).

## 2. Eierhandlinger (NAS)

Ingen påkrevde. Valgfri kontroll (`NOT VERIFIED`):

1. Stopp den lokale modellen og still et helsespørsmål (vent gjerne ut tidsavbruddet): svaret skal være «Dette kan bare besvares av en lokal modell …» fra første forsøk, ikke en feil. Start modellen igjen etterpå.
2. Med rådsnøkler og et budsjett som er brukt opp: «bruk AI-rådet: …» skal gi budsjettmeldingen.

## 3. Kjente grenser

- Er tekst alt strømmet eller et verktøy utført når den lokale modellen feiler, gjelder dagens feil- og avbruddsveier (et ferdig svar ville vært usant).
- Reserven etter en feilet skyrute for verktøy prøver kun `gemma_local`/`gemma_hosted` (D-431, uendret): med bare `local_llm` får en slik begrenset tur det norske svaret selv om `local_llm` kunne svart.
- Feiler forslagsutvalget, fanges kun finansordene (helse og annet klassifiseres på innholdet, som før).
- Med begrenset-vakten av følger finanslåsen ikke med til neste tur (som før). Minneuttrekket fulgte heller ikke med da pakken ble bygget; det er rettet i D-577 (uttrekket går aldri lavere enn turens nivå).

## 4. NOT VERIFIED

Ekte leverandører, ekte lokal modell (Ollama), ekte NAS. Alt er testet hermetisk.

## 5. Tilbakerulling

Revert av merge-committen. Ingen data eller skjema å rulle tilbake.

## 6. Tester

`apps/api/test/pcfix2-unavailable-model.test.ts`, `modules/model-gateway/test/pcfix2-council-member-failures.test.ts`, og flytsteget i `modules/system/test/flows/core/ch-02.flow.test.ts` (ekte api mot FakeWorld: helsespørsmål med bare skynøkkel).
