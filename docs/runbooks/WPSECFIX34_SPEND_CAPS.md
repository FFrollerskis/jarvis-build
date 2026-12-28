# WPSECFIX34: kortgrenser og annonsebudsjetter i den samlede utbetalingsgrensen

Gjelder pakken WP-SECFIX34 (D-497). Bygger på WP-SECFIX28 ([WPSECFIX28_PAYOUT_CAP.md](WPSECFIX28_PAYOUT_CAP.md)). Ingen nytt flagg. Migrasjon 320. Ny konfigurasjon: `JARVIS_WALLESTER_AMOUNT_UNIT` (§6).

## 1. Hva som gjelder

- Utbetalingsgrensen (dag og eventuelt måned, per valuta) teller nå også **økt eksponering** fra:
  - periodegrensene på et Wallester-kort (`submit_card`, `update_spend_policy`);
  - budsjettet i Google Ads, Meta, LinkedIn og TikTok (`set_campaign_budget`, `set_ad_set_budget`, `set_campaign_daily_budget`).
- Samme lås, samme avslag, samme revisjon og samme behandling av ukjent utfall som for utbetalinger. Uten aktiv dagsgrense i valutaen nektes enhver økning.
- Senking av en kjent ramme går alltid: den krever ingen grense og frigir ingenting.
- Reservasjonen skrives og committes **før** leverandørkallet (tabell `finance_payout_cap_reservations`).

## 2. Hvordan økningen regnes

Hver reservasjon har to tall: økningen i døgnvinduet og økningen i månedsvinduet. Vanlige utbetalinger har samme beløp i begge.

| Sak | Dagramme | Månedsramme |
| --- | --- | --- |
| Kort | minste definerte av dag-, uke- og månedsgrensen | minste av måned, uke×6 og dag×31 |
| Annonse, dagsbudsjett | beløpet | beløpet×31 |
| TikTok, totalbudsjett | totalen | totalen |

Økning = `max(0, ny ramme − gammel ramme)` i hvert vindu. Per-kjøp-grensen teller ikke (rammene begrenser).

**Gammel ramme:**

- Annonse: fersk lesing hos leverandøren rett før skrivingen. Kan den ikke leses (ingen budsjettmodus eller intet beløp), teller hele det nye.
- Kort: det laveste av det Jarvis har satt og fått bekreftet (reservasjonene) og leverandørens ekko. Et ubekreftet utfall kan bare senke dette grunnlaget, aldri lage det.
- Kort fra før pakken: ekkoet, ellers ønsket policy når ingen endring er forsøkt siden innsendingen (en endring inntil to minutter før innsendingen ble fullført regnes med), ellers **ukjent** (hele det nye teller). Det samme gjelder et felt uten ekko på et slikt kort: en grense fjernet før pakken kan fortsatt stå hos leverandøren.
- En grense Jarvis aldri har satt er «ikke satt» (ubegrenset), ikke null kroner. Å legge til en første grense på et ubegrenset kort er derfor en innstramming (teller 0).

Annonsebeløp oppgis i øre (1/100 av kontovalutaen) og regnes om til valutaens minste enhet: valutaer uten desimaler rundes opp, valutaer med tre desimaler ganges med 10. Uleselig kontovaluta nektes.

## 3. Endringer på et sendt kort

- Bare det eieren endrer sendes, pluss det leverandøren kjennes å ha. En ren kanal-endring sender bare sikkerhetsinnstillingene (`.../security`), en ren grense-endring bare grensene (`.../limits`).
- En **uavklart sperring** (kanalen står på ifølge ekkoet, men er bedt slått av) sendes på nytt sammen med neste grense-endring, så raden ikke sier `applied` mens kanalen står på.
- **Ønsket policy får et løft først når leverandøren har bekreftet det.** Et avslått eller uavklart løft blir ikke liggende og sendes aldri på nytt av en senere endring. Et sikkert avslag setter feltene tilbake; et ukjent utfall beholder den strengeste verdien.
- En ren innstramming (lavere grense, kanal av) nektes aldri av taket eller nødbryteren.
- Nødbryteren nekter alt som kan løsne noe hos leverandøren, sammenlignet med det Jarvis vet (ikke med det som er forsøkt).
- **Gammelt kort med forsøkte, aldri bekreftede endringer:** Jarvis vet ikke hva leverandøren har. Der regnes enhver ny grense som en mulig heving (den veies, og med nødbryter på nektes den, også om den er lavere), og endres én kanal, sendes de ukjente kanalene som av. Slå av kanaler eller frys kortet i stedet.
- Per-kjøp-grensen kan ikke fjernes hos leverandøren (`null` utelates i PATCH): den blir stående i Jarvis også. Sett et høyere tall i stedet.
- `sync_state` står som `pending` så lenge en endring er ubekreftet.

## 4. Avslag

| Melding | Betydning |
| --- | --- |
| `payout_cap_missing: ingen dagsgrense for <valuta> - endringen er ikke sendt` | publiser en dagsgrense i valutaen |
| `payout_cap_exceeded: utbetalingsgrensen for <valuta> er nådd - endringen ikke sendt` | vent til neste vindu eller hev grensen |
| `payout_cap_unreadable: utbetalingsgrensen kan ikke leses - ikke sendt` | databasefeil, uleselig valuta eller porten ikke koblet |
| `payout_cap_limit_required: sett en dag-, uke- eller månedsgrense på kortet` | kortet har ingen periodegrense: innsending, eller en endring som løsner kortet (eller der kortets gjeldende grenser er ukjente) |
| `payout_cap_limit_removal: grensen kan ikke fjernes - sett et høyere tall` | dag-, uke- og månedsgrenser kan heves, ikke nulles |
| `wallester_amount_unit_missing: beløpsenheten er ikke satt - ingen grense sendt` | utenfor sandkassen: sett `JARVIS_WALLESTER_AMOUNT_UNIT` (§6) |
| `wallester_amount_unit_invalid: beløpsenheten er ugyldig - ingen grense sendt` | verdien må være `minor` eller `major` |

Ved avslag er ingenting reservert og ingen leverandør kalt. Connector-helsen røres ikke. Hvert avslag fra taket revideres som `finance.payout_cap_denied`, fra enheten som `finance.card_limit_unit_denied` (kode og hvilken rad; aldri beløp).

## 5. Utfallet

- Bare et entydig leverandøravslag (4xx unntatt 408/409, eller en feil bevist før sending) frigir reservasjonen.
- Tidsavbrudd, 5xx, 408/409, uleselig svar, delvis utført (kortgrensene satt, kanalene feilet), ubekreftet ekko og etterkontroll som ikke stemmer: reservasjonen står som `unknown` og **teller** i vinduet for det seneste forsøket.
- Et nytt forsøk på nøyaktig samme endring gjenbruker raden (teller ikke to ganger). Et annet beløp er en ny reservasjon.
- En reservasjon uten utfall etter 5 minutter regnes som ukjent ved et nytt forsøk (prosessen døde).
- Et kortutkast med ukjent innsendingsutfall avklares som før (`FINANCE_D_CHAIN.md` §11); reservasjonen teller ut vinduet uansett.
- Det finnes ingen manuell frigivelse: en ukjent reservasjon teller til døgnet (og måneden) den står i er passert. Frys og lukking av kort er aldri begrenset av grensen.

## 6. Beløpsenheten hos Wallester

Enheten i Wallesters beløpsfelt er ikke verifisert mot leverandørdokumentasjon, så Jarvis gjetter den ikke ved skriving:

- `JARVIS_WALLESTER_AMOUNT_UNIT` = `minor` (heltall i øre/cent) eller `major` (desimaltall i hovedenheten, etter valutaens antall desimaler). Taket og databasen regner alltid i minste enhet; konverteringen skjer i transporten og webhook-leseren, begge veier.
- Uten verdi skrives grenser bare når `JARVIS_WALLESTER_ENVIRONMENT` er uttrykkelig `sandbox` (da brukes `minor`). Ellers, også uten miljøvariabel, nektes innsending av kort med grenser og enhver endring av grenser, også senking. Kanal-sperring, frys og lukking virker.
- Uten verdi **leses** beløp som `minor`. Bruker leverandøren hovedenheter, avvises desimalbeløp i webhooks, men hele tall leses 100 ganger for lavt i kort-transaksjonene (ikke i taket).
- Aktivering og opphevet frys gjør tidligere sendte grenser aktive. De er ikke gated av enheten: kontroller grensene på gamle kort i Wallesters portal før du aktiverer dem.

**Eierhandling: bekreft enheten i sandkassen, sett variabelen.**

1. Sett `JARVIS_WALLESTER_ENVIRONMENT=sandbox` med sandkasse-adresse og -nøkler, la `JARVIS_WALLESTER_AMOUNT_UNIT` stå tom, og start api og worker.
2. Publiser en dagsgrense i kortets valuta, lag et testkort med en gjenkjennelig månedsgrense (100,00 = `10000`) og send det inn.
3. Les grensen i Wallesters portal: **100,00** betyr `minor`; **10 000,00** betyr `major`.
4. Sett `JARVIS_WALLESTER_AMOUNT_UNIT` til det portalen viser, start på nytt, endre grensen på testkortet og kontroller i portalen. Lukk testkortet.
5. I produksjon: `JARVIS_WALLESTER_ENVIRONMENT=production` og samme enhet, bare når sandkassen og produksjon bekreftet har samme kontrakt.

## 7. Hva teller IKKE, og hva er utenfor

- **Taket begrenser hvor mye rammene kan øke i et vindu, ikke hvor mye som brukes etterpå.** Et dagsbudsjett eller en kortgrense som står, brukes videre i senere døgn og måneder uten å telle på nytt.
- Teller ikke: aktivering og opphevet frys av kort, kanaler (minibank/nett/kontaktløst), start/aktivering av kampanjer og annonser, **bud** (`set_ad_group_bid`, `set_ad_set_bid`: de setter et beløp per klikk/resultat, men budsjettet avgrenser utgiften) og nøkkelord.
- **Ikke dekket av taket:** SMS og anrop, bilde- og videogenerering, søke- og kart-API-er, bil-lading, automasjonsverktøyene `mcp_zapier`, `make` og `n8n` og andre kall som koster penger uten å oppgi et beløp. Eierens bekreftede kall blokkeres ikke.
- Jarvis setter bare Wallesters **kjøpsgrenser** (`*_purchase`), ikke egne grenser for kontantuttak. Om kjøpsgrensen også gjelder uttak er ikke verifisert, så et kort med minibank på kan ha uttak som taket ikke dekker.
- Ved innsending bekreftes ikke grensene med en ny lesing: at Wallester anvender dem ved opprettelsen er ikke verifisert.
- Kortgrenser endret utenfor Jarvis er usynlige. Er en grense senket hos leverandøren, telles en senere heving i Jarvis for lavt. Annonsebudsjett leses ferskt og fanger endringer utenfor Jarvis.

## 8. Utrulling

1. Kjør migreringen (320, kun utvidende).
2. Publiser dagsgrense (og eventuelt månedsgrense) for **hver valuta** som kortene og annonsekontoene bruker, før api og worker startes på ny kode (eller straks etter). Imellom nektes alle kortinnsendinger og økninger; senking går. Kommandoene står i WPSECFIX28 §3.
3. Sett månedsgrensen med dag×31 i tankene: ett dagsbudsjett på 1 000 kr teller 31 000 kr i måneden.
4. Kort uten dag-, uke- eller månedsgrense må få en før innsending.
5. Wallester: bekreft enheten (§6). Uten den nekter en produksjonsoppsatt installasjon alle grenseskrivinger.

## 9. Rulle tilbake

Kode fra før pakken leser ikke tabellen; migreringen kan stå. Kortgrenser og annonsebudsjetter teller da ikke lenger mot grensen, utbetalinger teller som før (WPSECFIX28). Går du tilbake til kode fra før WPSECFIX28, følg WPSECFIX28 §7.

## 10. Data

`finance_payout_cap_reservations`: beløpsøkninger og rammer i minste enhet, mål (kort-id eller kampanje-/annonsesett-id), person, sesjon og utfall. RLS (tenant og minnerom). Slettes et minnerom, fjernes radene i det, og summen for inneværende døgn og måned blir tilsvarende lavere.

## 11. NOT VERIFIED

- Ingen kjøring mot Wallester, Google Ads, Meta, LinkedIn, TikTok eller på NAS; alt er bevist mot lokale falske leverandører og lokal Postgres.
- Enheten i Wallesters beløpsfelt (§6).
- Hva Wallester gjør med et utelatt felt i PATCH (antatt: feltet står urørt), og at PATCH er delvis oppdatering for både grenser og sikkerhetsinnstillinger. Jarvis har ikke noe lese-endepunkt for kortets grenser.
- Taket vurderes i kortets valuta. At Wallester belaster kortet i den valutaen (og ikke i kontoens) er ikke verifisert.
- TikToks sti og felt for budsjett er fortsatt uverifiserte (merket i verktøyet fra før).
