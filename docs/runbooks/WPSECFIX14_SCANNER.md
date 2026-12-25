# WP-SECFIX14 - hull i den felles hemmelighetsskanneren: runbook

**Status: koden er `WIRED` (alltid på: deterministisk kode i den delte skanneren, uten flagg og uten migrasjon) og `NOT VERIFIED` i drift.** Ingen NAS-observasjon er gjort; alt er testet med enhetstester, differensialtest og skaleringstester.

Gjelder `modules/core/src/services/secret-scan.ts`, `secret-scan-keys.ts`, `secret-scan-structured.ts`, `secret-scan-card-data.ts`, `secret-scan-card-fields.ts` og redigeringen i `modules/tool-gateway/src/credential-redaction.ts`, og dermed alle som bruker skanneren (logg, minne, revisjon, gateway). Bygger på WP-SEC2 (D-487) og WP-SECFIX12.

## 1. Hva som er rettet

| Område | Endring | Test (`modules/core/test/` der ikke annet står) |
|---|---|---|
| Kortnummer med andre tall ved siden av (sikkerhetskode, utløp, korte tall foran) | eget deteksjonspass fra hvert sifferløp; selve nummeret redigeres | `wpsecfix14-card-context.test.ts` |
| Kortnummer med uvanlig gruppering, også etter navn, PIN, `Authorization` og nøstede navn | grupper på minst fire sifre regnes som kort | samme |
| Kort, utløp og sikkerhetskode i loggtekst (`redactLogText`) | bestemmes av originalteksten og redigeres sammen med de andre funnene | `wpsecfix14-card-context.test.ts` |
| Kortnummer rett etter en bokstavelig linjeskift- eller tabulatorkode (`\n`, `\r`, `\t`) i serialisert tekst | koden regnes som skille, så hele nummeret redigeres | samme |
| Lange tallrekker skilt med mellomrom eller bindestrek | ved tvil redigeres det: et utsnitt regnes som kort når rekken begynner med det, det står rett etter et annet kort, eller det er skrevet slik et kort skrives (unntak: inne i en blandet liste med mange korte tall foran); andre grupperinger bare når få tall står ved siden av eller et ord for kort, passord, nøkkel eller PIN står foran. Unntak: så lenge det ikke er funnet et kort lenger foran i teksten, regnes fortløpende firesifrede tall (stiger med 1-100 fra gruppe til gruppe) bare som kort når de står først i rekken | samme |
| Utløp og sikkerhetskode (CVV/CVC) ved et kortnummer | egen funntype `card_data`: feltene rett etter nummeret (også eksportkolonner og over høyst to linjeskift), merkede felt (norske og engelske navn, bestemt form, vanlige omskrivninger, CCV, CID, PIN uten skilletegn, tabell- og fet skrift) og skrått utløp i et vindu rundt kortet, magnetstripedata | `wpsecfix14-card-data.test.ts`, `modules/tool-gateway/test/wpsecfix14-card-data-redaction.test.ts` |
| Kortfelt i strukturerte verdier | utløps- og kodefelt etter feltnavn når verdien har et kort; måned og år i samme objekt som kortnummeret; `code`/`kode` og måned/år i et underobjekt ved kortnummeret som har både måned og år (navnene `details`, `detaljer`, `card`, `kort`, eventuelt med `details`, `detaljer`, `info` eller `data` bak) | `wpsecfix14-card-data.test.ts` |
| Kortnummer lagret som tall i et kortfelt | redigeres som kortnummer | samme |
| Nøkkelnavn med ledd etter KEY, ledd for miljø eller versjon foran KEY, og miljøvariabler på formen `…_KEY_<ledd>` | tilleggsregler for fritekst, JSON og strukturerte felt | `wpsecfix14-key-names.test.ts` |
| Strukturerte nøkkelnavn med ledd for miljø, kopi eller versjon bak et hemmelighetsord | samme klasse som uten leddet | `wpsecfix14-key-tails.test.ts` |
| Uavsluttet privatnøkkel med spredt overskrift blant søskenfelt | søskenskanningen kjenner igjen overskriften også med blanke mellom bokstavene | `wpsecfix14-pem-header.test.ts` |
| Lineær tid for alle nye stier, også trimming av skilletegn bak en verdi | CPU-tid ved N og 4N tegn (100k til 400k), forhold høyst 8 | `wpsecfix14-scaling.test.ts` |

## 2. Invariant: nye regler legger bare til redigering

- Tilleggsspennene (også alle `card_data`) eier ingen tegn og endrer ikke hvor søket fortsetter, så de eldre reglene får aldri mindre å si.
- Navn som bare tilleggsreglene gjør hemmelige (`KeyClass.base` satt), erstattes først etter at søskenfeltene er skannet, så sammenhengen de gir naboene er den samme som før.
- Kontrollert med differensialtest mot skanneren fra `main`: 120 000 tilfeldige og fiendtlige tekster og 6 000 strukturer, ingen tegn den gamle redigerte står igjen; loggredaksjonen på samme måte med 100 000 linjer.

Når en regel endres: kjør differensialtesten på nytt. En regel som gjør et navn eller en verdi hemmelig kan ellers fjerne et funn et annet sted.

## 3. Avveininger (kategorier)

Utløp og sikkerhetskode:

- Heller for mye enn for lite: et tre- eller firesifret tall rett etter et kortnummer regnes som sikkerhetskode, og måned/år-former der som utløp. I en verdi med et kort maskeres også merkede felt og skrått utløp i de andre tekstfeltene.
- Beholdes: beløp og mengder med enhet eller valuta (også valutategn), desimaltall, datoer, klokkeslett, tall som fortsetter i et lengre nummer eller en ID, og tall som er skilt fra nummeret av andre ord.
- Grenser: rett etter hvert kort-treff (også overlappende) leses høyst fire felt, over høyst to linjeskift; merkede felt og skrått utløp leses omtrent 240 tegn foran og bak kortet.
- Uten kort i teksten redigeres et tre- eller firesifret tall etter CVV/CVC/CCV bare når det står et skilletegn mellom (`:`, `=`, `>`, `|`, «er», «is»), ellers er det vanlig tekst. Beløp og mengder med enhet (`250 kr`, `250 stk`, `100 %`) står. Andre tall etter skilletegn redigeres også når det ikke er en kode (`CVC er 450 personer`, `CVC: 250 gjester`, et årstall i en tabellrad med `CVC`): falske treff. Magnetstripespor redigeres alltid.
- Et årstall i starten av neste setning rett etter et kortnummer (`<kort>. 2026 var …`) redigeres som mulig sikkerhetskode: det kan ikke skilles fra en firesifret kode.
- Ikke dekket: umerkede tall som ikke står rett etter nummeret eller etter et merket felt; merkede felt utenfor vinduet; andre navn og skrivemåter enn de vanlige; utløp skrevet som punktumdato uten mellomrom rett etter nummeret; kortfelt i andre eller dypere strukturer enn dem i §1; tall som ikke ser ut som kort.

Kortnummer og nøkkelnavn:

- Kortdeteksjonen blant andre tall krever et nummer som ser ut som et kort; uvanlige utstedere og grupperinger dekkes ikke i alle tilfeller, og i enkelte lange tallrekker kan et kort ikke skilles fra en liste.
- Skanneren dekoder ikke innkodet tekst generelt (enkelte skjemakodede kortfelt gjenkjennes).
- Navn som beskriver noe om en nøkkel (sti, lengde, dato, fingeravtrykk, referanse) og id-navn utenfor miljøvariabel- og tilgangsnøkkelform regnes som referanser og redigeres ikke.
- Kodeuttrykk og kodekonstanter (kall, oppslag, maler, variabler, typer, stier i navnerom og filstier) regnes ikke som verdier i tilleggsreglene; variabler, oppslag og stier med tilfeldige ledd regnes likevel som verdier. Ledd bak KEY som ikke sier miljø eller versjon krever en verdi som ser tilfeldig ut.
- Listen over ledd for miljø, kopi og versjon er lukket, og markører for paginering og navn på tester regnes ikke som hemmelige.
- En verdi under et hemmelig nøkkelnavn erstattes helt, også når den ligner vanlig tekst.

## 4. Falske positive

Målt på 220 000 syntetiske linjer med vanlige tall (20 000 per kategori), antall linjer med minst ett funn, `main` mot denne koden:

| Kategori | Før | Etter |
|---|---|---|
| datoer, klokkeslett, ISO-tid, beløp, id-er, UUID, telefonnumre, kontonumre | 0 | 0 |
| ordrenumre | 1 928 | 1 928 (uendret eksisterende oppførsel) |
| blandede korte tall | 1 324 | 1 486 |
| rekker av firesifrede tall (3-10 per linje) | 2 413 (12 %) | 3 914 (20 %) |
| sum | 5 665 (2,6 %) | 7 328 (3,3 %) |

Økningen er i rekker av tall, der et utsnitt tilfeldigvis kan bestå kontrollsifferet. Et kort i en rekke av firesifrede tall kan ikke skilles fra rekken, så ved tvil redigeres det: av 1 000 linjer med 10 eller 20 firesifrede tall flagges ca. 32 % og 63 % (før ca. 20 % og 43 %). Blandede lister med mange korte tall foran (f.eks. porter) står.

Fortløpende rekker (id-er, porter, postnumre: tall som stiger med 1-100) flagges like ofte som før pakken: av 1 000 linjer med 8 eller 20 tall i rekkefølge fra 3000-6999 ca. 38 % og 58 %. Det nye deteksjonspasset tar da bare rekkens første utsnitt, mens det eldre kortsøket fortsatt leser rekken i bolker fra starten (oftest fire grupper om gangen), så en senere bolk som går opp i kontrollsifferet redigeres, som før (i `3402 … 3409` de fire siste). Står det et kort lenger foran i teksten, gjelder unntaket ikke, og rekken behandles som andre tallrekker.

Følge for brukeren når en linje flagges: teksten behandles som `SECRET_RESTRICTED` (bare lokal modell), tallene lagres redigert, og sluk som avviser hemmeligheter (f.eks. utgående meldinger med `content_contains_secret`) kan avvise den.

Med et kort i samme linje (110 000 linjer, 10 000 per form), andel linjer der et vanlig tall maskeres:

| Form | Andel |
|---|---|
| kvittering med beløp, dato og klokkeslett; logglinje med status, varighet og ordre; beløp med enhet; CSV med desimalbeløp; tabell med navn mellom; antall; tallet bak et ord; radnummer foran | 0 % |
| kortnummer fulgt av dato og klokkeslett uten ord mellom (kortmønsteret kan sluke deler av datoen) | 0,2 % |
| kortnummer fulgt direkte av et heltall på tre eller fire sifre (mellomrom eller semikolon imellom) | 93-98 % (med hensikt: kan være sikkerhetskoden) |

## 5. Ytelse

Alle nye stier vokser lineært: for de tregeste formene er tiden målt ved 200 000 til 1 600 000 tegn og følger størrelsen (ved dobling ca. 1,7-2,4 ganger, enkeltutslag opp mot 3 på en belastet maskin). Verste målte form på 400 000 tegn tar ca. 200-300 ms (`main` ca. 40-100 ms). Tekster tett med kort og tilleggsfelt tar opptil ca. 6 ganger så lang tid som før, vanlig tekst ca. 40-60 ms (før ca. 25-50 ms). Loggtekst der de lokale mønstrene slår til, skannes også i originalen og tar ca. 1,5-5 ganger så lang tid som å skanne bare den redigerte teksten (400 000 tegn: ca. 60-300 ms; tettpakkede `KEY=`-former med kort opp mot ca. 3 s). Målt på en delt maskin, så tallene er omtrentlige. Skaleringstestene måler CPU-tid ved N og 4N tegn og regner et forhold over 8 som superlineært (lineært ca. 4, kvadratisk ca. 16); et utslag bekreftes med flere målinger.

## 6. Drift, eierhandlinger og tilbakerulling

- Ingen eierhandlinger: ingenting å konfigurere og ingenting å migrere. Endringen tas i bruk ved neste utrulling av koden. Data som allerede er lagret, skannes ikke på nytt.
- `NOT VERIFIED`: observasjon av redigering i ekte logg, minne og revisjon etter utrulling.
- Tilbakerulling: revertér merge-committen (kun kode, ingen data endres). Det åpner hullene i §1 igjen.
