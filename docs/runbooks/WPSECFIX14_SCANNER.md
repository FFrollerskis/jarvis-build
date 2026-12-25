# WP-SECFIX14 - hull i den felles hemmelighetsskanneren: runbook

**Status: koden er `WIRED` (alltid på: deterministisk kode i den delte skanneren, uten flagg og uten migrasjon) og `NOT VERIFIED` i drift.** Ingen NAS-observasjon er gjort; alt er testet med enhetstester, differensialtest og skaleringstester.

Gjelder `modules/core/src/services/secret-scan.ts`, `secret-scan-keys.ts`, `secret-scan-structured.ts`, `secret-scan-card-data.ts`, `secret-scan-card-fields.ts` og redigeringen i `modules/tool-gateway/src/credential-redaction.ts`, og dermed alle som bruker skanneren (logg, minne, revisjon, gateway). Bygger på WP-SEC2 (D-487) og WP-SECFIX12.

## 1. Hva som er rettet

| Område | Endring | Test (`modules/core/test/` der ikke annet står) |
|---|---|---|
| Kortnummer med andre tall ved siden av (sikkerhetskode, utløp, korte tall foran) | eget deteksjonspass fra hvert sifferløp; selve nummeret redigeres | `wpsecfix14-card-context.test.ts` |
| Kortnummer med uvanlig gruppering, også etter navn, PIN, `Authorization` og nøstede navn | grupper på minst fire sifre regnes som kort | samme |
| Utløp og sikkerhetskode (CVV/CVC) ved et kortnummer | redigeres med egen funntype `card_data`: feltene rett etter nummeret, merkede felt (norske og engelske navn, også bestemt form og vanlige omskrivninger) og skrått utløp i et vindu rundt kortet, utløps- og kodefelt etter feltnavn i strukturerte verdier, magnetstripedata | `wpsecfix14-card-data.test.ts`, `modules/tool-gateway/test/wpsecfix14-card-data-redaction.test.ts` |
| Kortnummer lagret som tall i et kortfelt | redigeres som kortnummer | samme |
| Nøkkelnavn med ledd etter KEY og miljøvariabler på formen `…_KEY_<ledd>` | tilleggsregler for fritekst, JSON og strukturerte felt | `wpsecfix14-key-names.test.ts` |
| Strukturerte nøkkelnavn med ledd for miljø, kopi eller versjon bak et hemmelighetsord | samme klasse som uten leddet | `wpsecfix14-key-tails.test.ts` |
| Uavsluttet privatnøkkel med spredt overskrift blant søskenfelt | søskenskanningen kjenner igjen overskriften også med blanke mellom bokstavene | `wpsecfix14-pem-header.test.ts` |
| Lineær tid for alle nye stier | skalering målt med dobling (100k til 400k) | `wpsecfix14-scaling.test.ts` |

## 2. Invariant: nye regler legger bare til redigering

- Tilleggsspennene (også alle `card_data`) eier ingen tegn og endrer ikke hvor søket fortsetter, så de eldre reglene får aldri mindre å si.
- Navn som bare tilleggsreglene gjør hemmelige (`KeyClass.base` satt), erstattes først etter at søskenfeltene er skannet, så sammenhengen de gir naboene er den samme som før.
- Kontrollert med differensialtest mot skanneren fra `main`: 120 000 tilfeldige og fiendtlige tekster og 6 000 strukturer, ingen tegn den gamle redigerte står igjen.

Når en regel endres: kjør differensialtesten på nytt. En regel som gjør et navn eller en verdi hemmelig kan ellers fjerne et funn et annet sted.

## 3. Avveininger (kategorier)

Utløp og sikkerhetskode:

- Heller for mye enn for lite: et tre- eller firesifret tall rett etter et kortnummer regnes som sikkerhetskode, og måned/år-former der som utløp. I en verdi med et kort maskeres også merkede felt og skrått utløp i de andre tekstfeltene.
- Beholdes: beløp og mengder med enhet eller valuta, desimaltall, datoer, klokkeslett, tall som fortsetter i et lengre nummer eller en ID, og tall som er skilt fra nummeret av andre ord.
- Kortdata søkes bare ved et kort (eller et kortmerke). Unntak som alltid redigeres: en merket CVV/CVC-kode og magnetstripespor.
- Ikke dekket: umerkede tall som ikke står rett etter nummeret eller etter et merket felt, merkede felt utenfor et avgrenset vindu rundt kortet, andre navn og skrivemåter enn de vanlige, og tall som ikke ser ut som kort.

Kortnummer og nøkkelnavn:

- Kortdeteksjonen blant andre tall krever et nummer som ser ut som et kort; uvanlige utstedere og skrivemåter dekkes ikke i alle tilfeller.
- Navn som beskriver noe om en nøkkel (sti, lengde, dato, fingeravtrykk, referanse) og id-navn utenfor miljøvariabel- og tilgangsnøkkelform regnes som referanser og redigeres ikke.
- Listen over ledd for miljø, kopi og versjon er lukket, og markører for paginering og navn på tester regnes ikke som hemmelige.
- En verdi under et hemmelig nøkkelnavn erstattes helt, også når den ligner vanlig tekst.

## 4. Falske positive

Målt på 220 000 syntetiske linjer med vanlige tall (20 000 per kategori), antall linjer med minst ett funn:

| Kategori | Før | Etter |
|---|---|---|
| datoer, klokkeslett, ISO-tid, beløp, id-er, UUID, telefonnumre, kontonumre | 0 | 0 |
| ordrenumre | 1 928 | 1 928 (uendret eksisterende oppførsel) |
| blandede korte tall | 1 324 | 1 486 |
| rekker av firesifrede tall (3-10 per linje) | 2 413 (12 %) | 3 914 (20 %) |
| sum | 5 665 (2,6 %) | 7 328 (3,3 %) |

Den eneste merkbare økningen der er lange rekker av firesifrede tall, som tilfeldigvis kan bestå kontrollsifferet.

Med et kort i samme linje (110 000 linjer, 10 000 per form), andel linjer der et vanlig tall maskeres:

| Form | Andel |
|---|---|
| kvittering med beløp, dato og klokkeslett; logglinje med status, varighet og ordre; beløp med enhet; tabell med navn mellom; tallet bak et ord; radnummer foran | 0 % |
| kortnummer fulgt av dato og klokkeslett uten ord mellom (kortmønsteret kan sluke deler av datoen) | 0,2 % |
| kortnummer fulgt direkte av et heltall på tre eller fire sifre (skilt med mellomrom eller semikolon) | 93-98 % (med hensikt: kan være sikkerhetskoden) |

## 5. Ytelse

Alle nye stier er lineære (målt opp til 800 000 tegn). Verste målte form på 400 000 tegn tar ca. 210 ms (før ca. 85 ms). Tekster tett med kort og tilleggsfelt tar opptil ca. 3,5 ganger så lang tid som før, vanlig tekst ca. 55 ms (før ca. 45 ms). Skaleringstestene måler forhold mellom to størrelser og kan slå ut på støy på en hardt belastet maskin; et utslag bekreftes ved å måle på nytt i ro.

## 6. Drift, eierhandlinger og tilbakerulling

- Ingen eierhandlinger: ingenting å konfigurere og ingenting å migrere. Endringen tas i bruk ved neste utrulling av koden. Data som allerede er lagret, skannes ikke på nytt.
- `NOT VERIFIED`: observasjon av redigering i ekte logg, minne og revisjon etter utrulling.
- Tilbakerulling: revertér merge-committen (kun kode, ingen data endres). Det åpner hullene i §1 igjen.
