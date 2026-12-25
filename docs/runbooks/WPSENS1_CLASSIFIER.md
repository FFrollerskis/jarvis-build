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
- «skade på» en gjenstand: bil, tak, hus, vegg, bygg, leilighet, telefon, skjerm, båt, disk, utstyr og rute, samt vindu, gulv, motor og grunnmur, men de fire siste bare i bestemt form («motor cortex» og «gulv og vegger i bekkenet» låses). Følger en nivåbetegnelse, også i parentes («disk L4-L5», «disken (C5)»), er det en virvelskive og setningen låses;
- «at …» bare når leddsetningen nevner en bygg- eller teknikkting, ingen kroppsdel eller funksjon står i nærheten og det ikke står en person rett etter «at» (jeg, eg, han, hun, vi, me, dei, barna, borna, ungene, ungane, sonen, mamma …, min, hans …; «de» regnes ikke, det er også en artikkel).

De tre første punktene gjelder bare når funnet ikke er i/på/ved/etter/utenfor/gjennom … en kroppsdel, et organ, en funksjon, en prøve eller et hjelpemiddel (bokmål og nynorsk, også etter «med å» og med en retning foran en ubestemt form): «skade på gulvet i underlivet», «en typefeil i DNA-et mitt», «asbestholdig puss i lungene» og «sopp i taket i munnen» låses.

Nynorsk «ein» er ikke et forledd som fritar et funn: etter «ein» låses det, også når ordet bak er et byggord.

Strengeste regel gir noen falske treff: «store mangler ved boligen», «alvorlige feil i koden», «skade på bilen på venstre side», «at vi har fukt i kjelleren» og byggfunn med «ein» foran låses, og det samme gjør «at …» uten en kjent bygg- eller teknikkting. Kroppsord og nivåbetegnelser brukt om teknikk, og ord med to betydninger, kan også låse, det samme kan betalingsfraser om programvare som ikke står på unntakslisten.

Kjente grenser (beskrevet som kategorier, uten eksempler, fordi repoet er offentlig):

- **Funnunntaket er en svarteliste.** Det som ikke står på listene, kan bli regnet som et bygg- eller teknikkfunn. Listene dekker fortsatt ikke: prøver og undersøkelser utover de oppførte; rus, psyke og seksuell funksjon utover de oppførte ordene; sammensatte og ubestemte kroppsord; andre preposisjoner og stedsuttrykk; andre verb etter «med å»; andre betegnelser på personer i «at …»; og andre fagkoder enn de oppførte nivåbetegnelsene.
- **Bilder og faste uttrykk.** Uttrykk om noe kjedelig eller om at noe ikke er viktig fjernes før helsemønstrene prøves. Et ekte utsagn i samme setning, eller en formulering som likner uttrykket, kan dermed forbli ulåst.
- **Gjeld og betaling.** Et beløp uten enhet etter et henvisningsord leses som en henvisning. Et betalingsutsagn rett foran et programvareord på samme linje leses som programvare. «Dårlig råd fra» et ord som begynner som en kjent kilde leses som råd fra andre. Etterslep formulert på andre måter enn de oppførte fanges ikke.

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
