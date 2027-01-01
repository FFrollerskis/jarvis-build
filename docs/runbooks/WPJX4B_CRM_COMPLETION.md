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

Alle tre er `owner_only` (gatewayen nekter andre ved utførelse) og går gjennom Tool Gateway. Merge og split skriver i tillegg til revisjonen og `business_change_log` (kun id-er), krever en person i identiteten, og tenanten i identiteten må være tenanten det gjelder. Revisjonsradene bærer person, økt og `task_id` når den finnes. Modellen har **ingen** idempotensnøkkel: et nytt kall for noe som alt er gjort avvises (`already_merged`/`already_split`), og en godkjent bekreftelse utføres én gang (gatewayens egen nøkkel). Tjenesten godtar fortsatt et token (8-128 tegn: `a-z A-Z 0-9 . _ : = -`) fra programmatiske kallere: samme nøkkel og innhold gir samme kvittering (også ved samtidige kall), annet innhold avvises, og er sammenslåingen delt opp siden, avvises nøkkelen (det meldes aldri at noe er utført).

**Når verktøyene tilbys** (utvalg, ikke autorisasjon): meldingen har et CRM-ord (kontakt, selskap, kunde, firma, bedrift, CRM) eller «duplikat» nær sammenslåingsverbet («slå sammen de to kontaktene», «del opp sammenslåingen», «finnes det duplikater blant selskapene?»), er en bar duplikatforespørsel («finn duplikatene», «rydd opp i duplikatene»), eller er en oppfølging: med et pronomen («slå dem sammen», «slå sammen de to») når en av eierens tre forrige meldinger var en slik forespørsel eller nevnte et CRM-ord, ellers («slå sammen Alfa og Beta») bare etter en slik forespørsel. Et bart «duplikater» regnes ikke som CRM når samme melding nevner et annet sted eller en annen slags ting (Drive, filer, e-post, fakturaer, regneark, Jira m.fl.); «samme e-post/mail/fakturaadresse» er kjennetegnet på en duplikat og teller ikke som annet sted (unntatt «samme e-post to/mange/2 ganger», som handler om e-poster). Bare duplikatforespørsler og oppfølginger uten en tydelig sammenslåingsforespørsel før er tvetydige: turen arver da fortsatt tjenestene fra forrige meldinger ved siden av sammenslåingsverktøyene, men disse kan fortrenge andre lesinger innenfor verktøybudsjettet (12 verktøy; verktøyene finnes kun i web-chat). En sammenslåingsforespørsel tilbyr også `find_contacts`/`find_companies`; en arvet oppfølging uten handlingsord («ja, gjør det») gir bare duplikatlisten.

**Finanslåsen** (`SECRET_RESTRICTED`, kun lokal modell) blir aldri svakere av sammenslåingsverktøyene: den settes av det turen velger, av det en sammenslåingstur ønsker eller arver (også verktøy som ikke fikk plass) og av utvalget slik det er uten sammenslåingsverktøyene (som med flagget av).

**Bekreftelseskortet** viser i tillegg til de bundne parameterne begge sider med firma (kontakter), opprettet-dato og antall koblede rader, for oppdeling også antall rader sammenslåingen flyttet, og for kontakter at samtykke vurderes samlet (strengeste gjelder). Aldri e-post eller telefon. Opplysningene er kun visning (aldri del av bindingen) og går ikke til modellen. Feiler oppslaget, står det på kortet. Verktøyet heter `list_duplicate_candidates` og ikke `list_merge_candidates` fordi et leseverktøy med «merge» i navnet leses som en skriving av tilgangsvakten.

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
2. En tilbaketrekking eller et avslag registrert mens kontaktene var én post gjelder begge **også etter split**, til kontakten har en egen ny beslutning - eller den andre selv endret det mens de fortsatt var ett uten opphold (et oppslag på e-post under sammenslåingen går til den aktive kontakten). Designvalg i D-627.
3. Ellers gjelder «gitt» bare når alle i gruppen har gitt, eller den aktive kontakten har gitt på nytt etter sammenslåingen.
4. Ellers finnes det ikke noe samtykke.

En sammenslåing gir altså aldri nytt samtykke og fjerner aldri en restriksjon. Historikklisten (`consent` sin liste over beslutninger) viser fortsatt beslutningene per kontakt; det er **vurderingen** som går over gruppen.

**Oppdeling skriver restriksjonene ut.** I samme transaksjon som oppdelingen legges det til en ny beslutning (kun `withdrawn`/`denied`, aldri et samtykke; append-only) på hver kontakt som etter regel 2 arver en restriksjon den ikke selv har som nyeste. Den er merket `evidence.origin = "crm_merge_split"` med `merge_id`, `split_id`, `from_contact_id` og `from_decision_id`, og svaret viser den (`consent_restrictions`). Dermed gir en lesing per kontaktrad (eldre kode) samme svar. Merket er reservert: vanlige skrivere av samtykke avvises. Kopien er kontaktens egen beslutning: den oppheves av en ny beslutning på samme kontakt (ikke av at den andre ombestemmer seg mens de er adskilt). Selve sammenslåingen opphever aldri en kopi. Slås de to sammen igjen og den andre DERETTER tar en nyere, uttrykkelig beslutning, teller kopien ikke så lenge de fortsatt er ett (eierens nyeste valg på den samlede posten gjelder); en beslutning fra en tidligere, avsluttet sammenslåing teller ikke. Etter en ny oppdeling teller kopien igjen. Det samme gjelder en videreført restriksjon uten kopi (regel 2): et nytt samtykke fra den andre i en SENERE sammenslåing løfter den bare så lenge de er ett; en kontakt som ikke selv har tatt en ny beslutning får den tilbake når de deles opp.

## 5. Sletting

Sletting av et minneområde (og av hele tenanten) tar `business_merge_ledger` sammen med kontaktene, selskapene og samtykket, i samme rom-transaksjon. Ingen andre sletteomfang rører den. Den slettes aldri alene: da kunne et trukket samtykke gjenoppstå.

## 6. Tilbakerulling

Koden er forover-only. **Før en eldre versjon kjøres mot en database med sammenslåinger må alle deles opp** (`split_merge`): eldre kode kjenner verken `merged_into_id` eller ledgeren, og ville lese samtykke per enkeltrad og vise sammenslåtte rader som egne. Etter oppdeling leser eldre kode det samme samtykket som ny kode (restriksjonene er skrevet ut, §4; unntaket for en skriving samtidig med oppdelingen står i §7). Å sette flagget av fjerner verktøyene, men beholder de sammenslåingene som er gjort (lesingene og samtykket følger dem fortsatt).

Vis hvilke sammenslåinger som ikke er delt opp (kun id-er). **Kjør som superbruker (`postgres`):** tabellen har FORCE RLS, så andre roller får et tomt svar uten feil.

```sql
SELECT m.merge_id, m.tenant_id, m.memory_space_id, m.entity_type, m.source_id, m.target_id
  FROM business_merge_ledger m
 WHERE m.action = 'merge'
   AND NOT EXISTS (SELECT 1 FROM business_merge_ledger s WHERE s.tenant_id = m.tenant_id AND s.reverses_merge_id = m.merge_id);
```

## 7. Kjente begrensninger

* Skrivestier som sjekker at et selskap eller en kontakt finnes (saker, drift, produkt, avtaler, samtalegraf, produktbruk) filtrerer ikke tombstoner selv; databasevakten avviser en ny kobling til en sammenslått rad (`business_reference_merged`).
* Målet beholder sine egne felter (navn, domene, status, e-post, telefon, eier); ingen felter slås sammen eller kopieres, og selskapets `status` (prospect/active/inactive/churned) hindrer ikke sammenslåing. Velg derfor målet med de verdiene som skal gjelde.
* Bekreftelseskortet viser ikke feltverdier ut over dette (ingen e-post eller telefon), og tilleggsopplysningene finnes kun på chatkortet (ikke på rådsforslag). Antall rader etter en sammenslåing kommer i svaret.
* Verktøyene velges av ord (§2): «slå sammen Alfa og Beta» uten CRM-ord eller en forespørsel rett før tilbyr dem ikke, og et kort «ja, gjør det» etter et forslag tilbyr bare duplikatlisten (skrivende verktøy krever et handlingsord, som ellers i Jarvis). Si «finn duplikatene blant kontaktene» (eller «selskapene») først, og så «slå dem sammen». Ordlisten for «et annet sted» (§2) er ikke uttømmende: en bar duplikatforespørsel om noe annet kan fortsatt tilby verktøyene (skriving krever uansett bekreftelse med navn og id-er). Den gjelder hele meldingen, så «Finn duplikatene. Send meg en e-post etterpå.» eller «Jeg importerte fra et regneark. Finn duplikatene.» tilbyr dem ikke: nevn «kontaktene» eller «selskapene».
* Kjente falske treff og bom i utvalget (skriving krever uansett bekreftelse med navn og id-er): «samme mail ligger dobbelt» eller «igjen og igjen» leses fortsatt som kjennetegn på en duplikat og tilbyr verktøyene; oppslag og hjemmekommandoer utenfor listen kan også tilby dem («slå kontakten opp i CRM sammen med meg», «slå musikken på i stua så vi sitter sammen med kunden»); og et navn som ender på lys, varme, alarm, ovn, lampen/lampa eller viften/vifta (eller ordet «TV», «Strøm» eller «Radio» alene) rett foran «på», «av», «opp» eller «ned» leses som en bryterkommando, så verktøyene tilbys ikke. Si da «slå sammen de to kontaktene for …». Uten CRM-ord tilbys de heller ikke når meldingen har et ord som begynner på «bilde» eller «foto» (f.eks. «bildeler» eller «fotostudio»): nevn «kontaktene» eller «selskapene».
* Oppslagene `find_contacts`/`find_companies` regnes som internt innhold. Når del b importerer ekstern tekst må det avklares hvordan den merkes (åpent punkt for del b).
* Et navn med skjulte eller styrende tegn gir ikke noe kort (`CONFIRMATION_HIDDEN_CHARACTERS`): raden kan da ikke slås sammen fra chatten.
* Rader i et annet minneområde som peker på kilden flyttes ikke (sammenslåingen ser dem ikke, og databasevakten gjelder innen området).
* Slås to kontakter i ulike selskaper sammen, beholder hver flyttet rad sitt `company_id`: en sak eller avtale kan da ha en kontakt som står på et annet selskap (opprettelsesregelen i support/avtaler/drift/produkt håndheves ikke av sammenslåingen). Oppdeling gjenoppretter utgangspunktet; slå heller sammen selskapene først.
* Samtykke etter sammenslåing: en tilbaketrekking eller et avslag på EN kontakt i gruppen gjelder til DEN kontakten får en ny beslutning (en ny registrering på den aktive kontakten opphever den ikke). Skal hele posten få nytt samtykke, må det også registreres på kilde-id-en (den sammenslåtte), eller etter en oppdeling. Det samme gjelder en kopi skrevet ved oppdeling, med unntaket i §4: tar den andre en beslutning etter en ny sammenslåing, teller ikke kopien mens de er ett.
* Et samtykke skrevet samtidig med en oppdeling (transaksjonen startet før den, raden kom inn etter at oppdelingen hadde lest) får et tidspunkt fra før oppdelingen. Ny kode anvender da regel 2 likevel, men det finnes ingen utskrevet kopi, så en eldre versjon etter en tilbakerulling (§6) ville bare lest kontaktens egne rader. Vinduet er millisekunder; lest ut av koden, ikke reprodusert.
* Ingen UI utover bekreftelseskortet; ingen automatisk sammenslåing.
* Sammenslåing av samtaleidentiteter (`conversation_identity_merges`) er en egen, eksisterende mekanisme og er ikke endret.

## 8. NOT VERIFIED / eksterne steg

* Ikke kjørt på NAS eller mot ekte data; migrasjon 226 er kun testet mot innebygd Postgres.
* Flagget er AV; å slå det på er eierens beslutning, etter aktiveringsportene for JX-4 i `config/continuity/activation.json` (G01, G02, G04, G12, HF1-DOD-06) (NAS: sett `JARVIS_CRM_IMPORT=on` for api-tjenesten og restart api).
* Del b (import) og del c (kundebilde) er ikke bygget.
