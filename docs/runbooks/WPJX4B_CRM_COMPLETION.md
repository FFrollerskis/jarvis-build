# WP-JX4b: fullføring av CRM på Business Graph (HF5 JX-4)

**Status: del a `WIRED` bak flagg (standard AV = `DORMANT`), `NOT VERIFIED`.** Import av kontakter (del b) og kundebildet med kilder (del c) er `NOT_BUILT` her. Ingen leverandør, ingen ny kjerneavhengighet (`CORE_DEPENDENCY_DECISION_REQUIRED=false`, D-49, D-64: CRM er `JARVIS_CANONICAL`). Den virkelige CRM-mappen er ikke levert (`BLOCKED_EXTERNAL`). Ingenting er `VERIFIED`: alt er testet hermetisk med syntetiske data, ikke på NAS og ikke mot ekte data.

## 1. Flagget `JARVIS_CRM_IMPORT`

Kun verdien `on` (eksakt) slår på; uten den finnes verken tjenesten eller verktøyene, og atferden er som før (paritetsbaselinene for verktøyutvalg passerer uendret). Flagget er registrert i `infra/local/service-env.mjs` (api), compose er regenerert, `config/system/gates.json` og `infra/local/profiles/full.env` kjenner det.

To ting er BEVISST uavhengig av flagget, og har ingen effekt uten rader i `business_merge_ledger`: samtykke løses over merge-gruppen (§4), og lesingene utelater sammenslåtte rader. Skrives det aldri en rad, er alt likt `main`.

## 2. Verktøyene (kun eieren)

| Verktøy | Klasse | Hva |
|---|---|---|
| `business.list_duplicate_candidates` | A (lesing) | Duplikatforslag og sammenslåinger som kan deles opp. Kun i web-chat, aldri i tale. Svaret regnes som ubetrodd tekst (navn og adresser kan komme fra importerte kilder). |
| `business.merge_records` | C | Slår `source` sammen inn i `target` (selskap eller kontakt). Krever eierens bundne bekreftelse med begge navnene og id-ene. |
| `business.split_merge` | C | Deler opp en sammenslåing igjen. Samme bekreftelse. |

Alle tre er `owner_only` (gatewayen nekter andre ved utførelse) og går gjennom Tool Gateway. Merge og split skriver i tillegg til revisjonen og `business_change_log` (kun id-er), krever en person i identiteten, og tenanten i identiteten må være tenanten det gjelder. En idempotensnøkkel er et token (8-128 tegn: `a-z A-Z 0-9 . _ : = -`): samme nøkkel og innhold gir samme kvittering (også ved samtidige kall); annet innhold avvises. Verktøyet heter `list_duplicate_candidates` og ikke `list_merge_candidates` fordi et leseverktøy med «merge» i navnet leses som en skriving av tilgangsvakten.

**Duplikatforslag (deterministiske, lukkede årsakskoder, aldri automatisk sammenslåing):** selskap: samme domene som ikke er et fritt e-postdomene; kontakt: lik e-post, likt telefonnummer (E.164) eller likt navn i samme selskap. Den eldste raden foreslås som mål. Par som er delt opp før, merkes. Høyst 20 000 rader per type leses (`truncated` sier fra).

## 3. Hva sammenslåing og oppdeling gjør

* Én transaksjon, rådgivende lås per tenant og område, og radlås på begge radene. En samtidig skriving som peker på kilden venter og tas med, eller avvises av databasevakten; den blir aldri hengende.
* Hver barnerad flyttes (selskap: kontakter, leads, muligheter, aktiviteter, oppfølginger, åpne sløyfer, saker, avtaler, produktpunkter, leverandører, brukskontoer, churn-vurderinger; kontakt: leads, muligheter, aktiviteter, oppfølginger, sløyfer, saker, avtaler, produktpunkter, leverandører, samtaleidentiteter). En ny kolonne som peker på selskap eller kontakt og ikke er i kartet, feller testen `wpjx4b-merge-catalog`.
* Kilden blir en «tombstone» (`merged_into_id`) og slettes ikke. Lesingene utelater den.
* Loggen `business_merge_ledger` (append-only, **kun id-er**, aldri navn eller e-post) husker nøyaktig hva som ble flyttet.
* **Split** flytter tilbake nøyaktig det sammenslåingen flyttet og som fortsatt peker på målet. Rader som er endret etterpå rapporteres (`changed`/`missing`) og overskrives aldri. Rader laget etter sammenslåingen blir stående på målet og listes. Er målet senere slått sammen videre, må det leddet deles opp først. En sammenslåing kan bare deles opp én gang.

Kryssgrense: kun rader i samme tenant og samme minneområde kan slås sammen.

## 4. Samtykke (ufravikelig)

`consent_decisions` og `consent_enforcement_events` flyttes **aldri**. Tilstanden løses over kontaktene ledgeren knytter sammen, og strengeste vinner:

1. Er nyeste beslutning for noen i den aktive gruppen trukket, nektet eller utløpt, gjelder den.
2. En tilbaketrekking eller et avslag registrert mens kontaktene var én post gjelder begge **også etter split**, til kontakten har en egen ny beslutning (et oppslag på e-post under sammenslåingen går til den aktive kontakten). Dette er et designvalg i pakken og foreslås logget som D-beslutning.
3. Ellers gjelder «gitt» bare når alle i gruppen har gitt, eller den aktive kontakten har gitt på nytt etter sammenslåingen.
4. Ellers finnes det ikke noe samtykke.

En sammenslåing gir altså aldri nytt samtykke. Historikklisten (`consent` sin liste over beslutninger) viser fortsatt beslutningene per kontakt; det er **vurderingen** som går over gruppen.

## 5. Sletting

Sletting av et minneområde (og av hele tenanten) tar `business_merge_ledger` sammen med kontaktene, selskapene og samtykket, i samme rom-transaksjon. Ingen andre sletteomfang rører den. Den slettes aldri alene: da kunne et trukket samtykke gjenoppstå.

## 6. Tilbakerulling

Koden er forover-only. **Før en eldre versjon kjøres mot en database med sammenslåinger må alle deles opp** (`split_merge`): eldre kode kjenner verken `merged_into_id` eller ledgeren, og ville lese samtykke per enkeltrad og vise sammenslåtte rader som egne. Å sette flagget av fjerner verktøyene, men beholder de sammenslåingene som er gjort (lesingene og samtykket følger dem fortsatt).

Vis hvilke sammenslåinger som ikke er delt opp (kun id-er; kjøres av drift med lesetilgang):

```sql
SELECT m.merge_id, m.tenant_id, m.memory_space_id, m.entity_type, m.source_id, m.target_id
  FROM business_merge_ledger m
 WHERE m.action = 'merge'
   AND NOT EXISTS (SELECT 1 FROM business_merge_ledger s WHERE s.tenant_id = m.tenant_id AND s.reverses_merge_id = m.merge_id);
```

## 7. Kjente begrensninger

* Skrivestier som sjekker at et selskap eller en kontakt finnes (saker, drift, produkt, avtaler, samtalegraf, produktbruk) filtrerer ikke tombstoner selv; databasevakten avviser en ny kobling til en sammenslått rad (`business_reference_merged`).
* Målet beholder sine egne felter (navn, domene, status, e-post, telefon, eier); ingen felter slås sammen eller kopieres, og selskapets `status` (prospect/active/inactive/churned) hindrer ikke sammenslåing. Velg derfor målet med de verdiene som skal gjelde.
* Bekreftelseskortet viser begge navnene og id-ene, men ikke feltverdier eller hvor mange rader som flyttes; antallet kommer i svaret etterpå.
* Et navn med skjulte eller styrende tegn gir ikke noe kort (`CONFIRMATION_HIDDEN_CHARACTERS`): raden kan da ikke slås sammen fra chatten.
* Rader i et annet minneområde som peker på kilden flyttes ikke (sammenslåingen ser dem ikke, og databasevakten gjelder innen området).
* Slås to kontakter i ulike selskaper sammen, beholder hver flyttet rad sitt `company_id`: en sak eller avtale kan da ha en kontakt som står på et annet selskap (opprettelsesregelen i support/avtaler/drift/produkt håndheves ikke av sammenslåingen). Oppdeling gjenoppretter utgangspunktet; slå heller sammen selskapene først.
* Samtykke etter sammenslåing: en tilbaketrekking eller et avslag på EN kontakt i gruppen gjelder til DEN kontakten får en ny beslutning (en ny registrering på den aktive kontakten opphever den ikke). Skal hele posten få nytt samtykke, må det også registreres på kilde-id-en (den sammenslåtte), eller etter en oppdeling.
* Ingen UI utover bekreftelseskortet; ingen automatisk sammenslåing.
* Sammenslåing av samtaleidentiteter (`conversation_identity_merges`) er en egen, eksisterende mekanisme og er ikke endret.

## 8. NOT VERIFIED / eksterne steg

* Ikke kjørt på NAS eller mot ekte data; migrasjon 226 er kun testet mot innebygd Postgres.
* Flagget er AV; å slå det på er eierens beslutning, etter aktiveringsportene for JX-4 i `config/continuity/activation.json` (G01, G02, G04, G12, HF1-DOD-06) (NAS: sett `JARVIS_CRM_IMPORT=on` for api-tjenesten og restart api).
* Del b (import) og del c (kundebilde) er ikke bygget.
