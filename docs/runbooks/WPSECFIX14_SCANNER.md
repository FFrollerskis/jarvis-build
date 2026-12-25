# WP-SECFIX14 - hull i den felles hemmelighetsskanneren: runbook

**Status: koden er `WIRED` (alltid på: deterministisk kode i den delte skanneren, uten flagg og uten migrasjon) og `NOT VERIFIED` i drift.** Ingen NAS-observasjon er gjort; alt er testet med enhetstester, differensialtest og skaleringstester.

Gjelder `modules/core/src/services/secret-scan.ts`, `secret-scan-keys.ts` og `secret-scan-structured.ts`, og dermed alle som bruker skanneren (logg, minne, revisjon, gateway). Bygger på WP-SEC2 (D-487) og WP-SECFIX12.

## 1. Hva som er rettet

| Område | Endring | Test (`modules/core/test/`) |
|---|---|---|
| Kortnummer med andre tall ved siden av (sikkerhetskode, utløp, korte tall foran) | eget deteksjonspass fra hvert sifferløp; selve nummeret redigeres | `wpsecfix14-card-context.test.ts` |
| Kortnummer med uvanlig gruppering, også etter navn, PIN, `Authorization` og nøstede navn | grupper på minst fire sifre regnes som kort | samme |
| Nøkkelnavn med ledd etter KEY og miljøvariabler på formen `…_KEY_<ledd>` | tilleggsregler for fritekst, JSON og strukturerte felt | `wpsecfix14-key-names.test.ts` |
| Uavsluttet privatnøkkel med spredt overskrift blant søskenfelt | søskenskanningen kjenner igjen overskriften også med blanke mellom bokstavene | `wpsecfix14-pem-header.test.ts` |
| Lineær tid for alle nye stier | skalering målt med dobling (100k til 400k) | `wpsecfix14-scaling.test.ts` |

## 2. Invariant: nye regler legger bare til redigering

- Tilleggsspennene eier ingen tegn og endrer ikke hvor søket fortsetter, så de eldre reglene får aldri mindre å si.
- Navn som bare tilleggsregelen gjør hemmelige (`KeyClass.base` satt), erstattes først etter at søskenfeltene er skannet, så sammenhengen de gir naboene er den samme som før.
- Kontrollert med differensialtest mot skanneren fra `main`: 120 000 tilfeldige og fiendtlige tekster og 6 000 strukturer, ingen tegn den gamle redigerte står igjen.

Når en regel endres: kjør differensialtesten på nytt. En regel som gjør et navn eller en verdi hemmelig kan ellers fjerne et funn et annet sted.

## 3. Avveininger (kategorier)

- Bare selve kortnummeret redigeres. Korte tilleggsopplysninger ved siden av beholdes med vilje: de har liten verdi uten nummeret, og en bredere sletting ville ødelagt vanlige tall.
- Kortdeteksjonen blant andre tall krever et nummer som ser ut som et kort; uvanlige utstedere og skrivemåter dekkes ikke i alle tilfeller.
- Navn som beskriver noe om en nøkkel (sti, lengde, dato, fingeravtrykk, referanse) og id-navn utenfor miljøvariabel- og tilgangsnøkkelform regnes som referanser og redigeres ikke.
- Over-redigering er den trygge retningen for hemmeligheter. En verdi under et nøkkelnavn erstattes derfor helt, også når den ligner vanlig tekst.

## 4. Falske positive

Målt på 220 000 syntetiske linjer med vanlige tall (20 000 per kategori), antall linjer med minst ett funn:

| Kategori | Før | Etter |
|---|---|---|
| datoer, klokkeslett, ISO-tid, beløp, id-er, UUID, telefonnumre, kontonumre | 0 | 0 |
| ordrenumre | 1 928 | 1 928 (uendret eksisterende oppførsel) |
| blandede korte tall | 1 324 | 1 486 |
| rekker av firesifrede tall (3-10 per linje) | 2 413 (12 %) | 3 914 (20 %) |
| sum | 5 665 (2,6 %) | 7 328 (3,3 %) |

Den eneste merkbare økningen er lange rekker av firesifrede tall, som tilfeldigvis kan bestå kontrollsifferet. Blir det et problem i praksis, er det eget scope (kortdeteksjonen må da kreve mer sammenheng).

## 5. Ytelse

Alle nye stier er lineære. Målt på 400 000 tegn: verste kjente form tar 180 ms (før 84 ms); vanlig tekst 66 ms (før 50 ms).

## 6. Drift, eierhandlinger og tilbakerulling

- Ingen eierhandlinger: ingenting å konfigurere og ingenting å migrere. Endringen tas i bruk ved neste utrulling av koden. Data som allerede er lagret, skannes ikke på nytt.
- `NOT VERIFIED`: observasjon av redigering i ekte logg, minne og revisjon etter utrulling.
- Tilbakerulling: revertér merge-committen (kun kode, ingen data endres). Det åpner hullene i §1 igjen.
