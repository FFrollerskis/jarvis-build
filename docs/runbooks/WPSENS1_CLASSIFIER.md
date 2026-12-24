# WP-SENS1 - helse- og gjeldsutsagn i hverdagsspråk (D-378)

**Status: `PARTIAL`. Bygget og testet lokalt, IKKE VERIFISERT (`NOT VERIFIED`) på eierens NAS/host.** Ingen flagg, ingen migrasjon, ingen ny avhengighet, ingen endring i rutingen eller i hva nivåene betyr. Kun hva som gjenkjennes er utvidet.

## 1. Hva som er bygget

`modules/model-gateway/src/health-debt-patterns.ts` er rene ord- og frasemønstre (bokmål, nynorsk, engelsk; ingen modell eller nettverk) som `classifyContentSensitivity` bruker i tillegg til stikkordene. De kan kun **heve** nivået til `SECRET_RESTRICTED` (kun lokal modell):

- **Helse:** legemiddelnavn og -klasser (også beroligende og sovemidler), dosering og injeksjon, diagnose- og prøve-fraser, sykdomsforkortelser (bare med sammenheng), henvisning/innleggelse, sykehusnavn i helsesammenheng, sykdom, plager og behandlinger (også sammensatte ord).
- **Gjeld og økonomi:** beløp som skyldes, betalingsproblemer og -krav, inndriving, konkurs, avslag på kreditt, lån og gjeld, og utsagn om egen trang økonomi. «Dårlig råd fra» en konsulent, rådgiver, bank, advokat, sjef, kollega, venn eller nabo leses derimot som råd fra andre; «dårlig råd fra neste måned», «… fra mandag» eller «… fra påske» er egen økonomi.

De tvetydige ordene fra D-450 (skatt, konto, penger, økonomi, operasjon, behandling, abort) låser fortsatt ingenting alene. Entydige kombinasjoner som «operasjon på» en kroppsdel og «tok abort» låser. Teknisk bruk av helse-ord (helsesjekk, systemhelse) er uendret.

### «Fikk påvist» og byggfunn

«Fikk/får påvist, konstatert, diagnostisert» låses, unntatt når funnet klart gjelder bygg eller teknikk:

- byggord, kjente sammensetninger (jordfeil, typefeil, minnelekkasje, fuktskade, setningssprekk …) og råte, også med beskrivende ord foran;
- funnord uten forledd (feil, problem, svakhet, mangel, lekkasje, sprekk) bare med artikkel, antall eller «elektrisk» foran;
- «skade på» en gjenstand: bil, tak, hus, vegg, bygg, leilighet, telefon, skjerm, båt, disk, utstyr og rute, samt vindu, gulv, motor og grunnmur, men de fire siste bare i bestemt form («motor cortex» og «gulv og vegger i bekkenet» låses);
- «at …» bare når leddsetningen nevner en bygg- eller teknikkting, ingen kroppsdel eller funksjon står i nærheten og det ikke står en person rett etter «at» (jeg, eg, han, hun, vi, me, dei, barna, ungene, mamma …, min, hans …; «de» regnes ikke, det er også en artikkel).

De tre første punktene gjelder bare når funnet ikke er i/på/ved/etter … en kroppsdel, et organ, en funksjon eller et hjelpemiddel: «skade på gulvet i underlivet», «en typefeil i DNA-et mitt», «asbestholdig puss i lungene» og «sopp i taket i munnen» låses.

Kjente grenser:

- Listen over kroppsdeler, hendelser og hjelpemidler er en svarteliste: et funn «i/på/etter» noe som ikke står der, kan bli regnet som byggfunn, f.eks. «en sprekk i en tann», «en feil i kroppen», «en lekkasje etter operasjonen», «en svakhet etter slaget» og «skade på disk L4-L5».
- Strengeste regel gir noen falske treff: «store mangler ved boligen», «alvorlige feil i koden», «skade på bilen på venstre side» og «at vi har fukt i kjelleren» låses, og det samme gjør «at …» uten en kjent bygg- eller teknikkting.
- Ikke dekket (prøvd med syntetiske setninger):
  - et bilde eller idiom kan skjule et utsagn i samme setning («det jeg tok rett før møtet var en sovepille», «røntgen viste at det er ikke noe beinbrudd»);
  - «jeg ligger etter med regningsbunken» (også «… betalingsforpliktelsene») gir bare `PRIVATE`, ikke `SECRET_RESTRICTED`;
  - et beløp uten enhet etter et henvisningsord («jeg skylder etter 12 000», «I owe my credit line 25,000»);
  - «behind on my rent» rett foran et programvareord på samme linje («rent team», «rent form») leses som programvare;
  - «dårlig råd fra» et ord som begynner som en kilde («bankkrisen») leses som råd fra andre;
  - «jeg tok en rein sovepille» og engelsk «it was such a sleeping pill» leses fortsatt som bilde på noe kjedelig.

## 2. Hva det betyr i praksis

- Flere meldinger besvares av den lokale modellen, og nye minneelementer med slik tekst får nivået `special`. Eldre meldinger i samtalen med slik tekst kan holdes utenfor skykall (D-384, D-450).
- **Verktøyresultater:** bare `memory.search` og `knowledge.*` skjermes før en skymodell ser dem. Resultater fra e-post, kalender og GitHub følger D-431 og går til skyen **uskjermet**, også når de inneholder helse- eller gjeldsutsagn. Denne pakken endrer ikke det.
- Laget er deterministiske mønstre som **ikke** fanger alle formuleringer. At en tekst ikke låses, betyr ikke at den er ufarlig. Dekningen på formuleringer utenfor testkorpuset er begrenset (målt som lav i en lokal stikkprøve).
- Strengeste regel vinner: teknikkprat og idiomer om helse eller penger kan også gi lokal modell.

## 3. Lagret minne (eiervalg)

Det nattlige `memory-resensitize-sweep` regner nivået på nytt med dagens mønstre. Standard er `report` (kun tellinger, `memory_resensitize_sweep_done`). Med `JARVIS_MEMORY_RESENSITIZE=apply` heves lagrede elementer (aldri senkes), med revisjonsspor per element (kun id og fra/til). Se tellingen i `report` før du velger `apply`.

## 4. `NOT VERIFIED`

- Legemiddellisten er ikke kontrollert mot et legemiddelregister.
- Hvor ofte mønstrene slår til i virkelig bruk er ikke målt; tallene i testene gjelder syntetiske korpus.
- Ingen kjøring på eierens NAS/host.

## 5. Tilbakerulling

Reverter commitene for WP-SENS1. Ingen skjema- eller dataendring kreves. Minner som er skrevet med `special` mens mønstrene var aktive, og elementer som allerede er hevet av `apply`, blir stående (senkes ikke automatisk).

## 6. Tester

`modules/model-gateway/test/wpsens1-health-debt.test.ts` (positivt og negativt korpus, festesetninger per regel) med `test/support/wpsens1-corpus.ts` og `wpsens1-pins.ts`, og ytelsestesten i `test/q52-known-gaps.test.ts` (lineær tid på lange, fiendtlige tekster).

Ved endringer: hvert sammensatte mønster må holdes under 20 000 tegn. Over det slår V8 av optimaliseringene, og et mønster prøves da på hver tegnposisjon (målt: lange tomrom gikk fra 33 til 600 ms). En test vokter grensen.
