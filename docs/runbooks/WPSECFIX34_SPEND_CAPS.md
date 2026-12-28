# WPSECFIX34: kortgrenser og annonsebudsjetter i den samlede utbetalingsgrensen

Gjelder pakken WP-SECFIX34 (D-497). Bygger på WP-SECFIX28 ([WPSECFIX28_PAYOUT_CAP.md](WPSECFIX28_PAYOUT_CAP.md)). Ingen nytt flagg. Migrasjon 320.

## 1. Hva som gjelder

- Utbetalingsgrensen (dag og eventuelt måned, per valuta) teller nå også **økt eksponering** fra:
  - periodegrensene på et Wallester-kort (`submit_card`, `update_spend_policy`);
  - budsjettet i Google Ads, Meta, LinkedIn og TikTok (`set_campaign_budget`, `set_ad_set_budget`, `set_campaign_daily_budget`).
- Samme lås, samme avslag, samme revisjon og samme behandling av ukjent utfall som for utbetalinger. Uten aktiv dagsgrense i valutaen nektes enhver økning.
- Senking av en kjent ramme går alltid: den krever ingen grense og frigir ingenting. Er den gamle rammen ukjent (punkt 2), teller hele den nye, også om den i praksis er lavere.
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
- Kort: det laveste av det Jarvis selv har satt (reservasjonene) og leverandørens bekreftede tall. Et kort fra før pakken: de bekreftede tallene, ellers ønsket policy når den ikke er endret siden innsendingen, ellers ukjent (hele det nye teller).
- En grense Jarvis aldri har satt er «ikke satt» (ubegrenset), ikke null kroner. Å legge til en første grense på et gammelt ubegrenset kort er derfor en innstramming (teller 0).

Annonsebeløp oppgis i øre (1/100 av kontovalutaen) og regnes om til valutaens minste enhet: valutaer uten desimaler rundes opp, valutaer med tre desimaler ganges med 10. Uleselig kontovaluta nektes.

## 3. Avslag

| Melding | Betydning |
| --- | --- |
| `payout_cap_missing: ingen dagsgrense for <valuta> - endringen er ikke sendt` | publiser en dagsgrense i valutaen |
| `payout_cap_exceeded: utbetalingsgrensen for <valuta> er nådd - endringen ikke sendt` | vent til neste vindu eller hev grensen |
| `payout_cap_unreadable: utbetalingsgrensen kan ikke leses - ikke sendt` | databasefeil, uleselig valuta eller porten ikke koblet |
| `payout_cap_limit_required: sett en dag-, uke- eller månedsgrense på kortet` | kortet har ingen periodegrense: innsending, eller en endring som løsner kortet (eller der kortets gjeldende grenser er ukjente) |
| `payout_cap_limit_removal: grensen kan ikke fjernes - sett et høyere tall` | dag-, uke- og månedsgrenser kan heves, ikke nulles |

Ved avslag er ingenting reservert og ingen leverandør kalt. Connector-helsen røres ikke. Hvert avslag revideres som `finance.payout_cap_denied` (kode, valuta og hvilken rad; aldri beløp).

## 4. Utfallet

- Bare et entydig leverandøravslag (4xx unntatt 408/409, eller en feil bevist før sending) frigir reservasjonen.
- Tidsavbrudd, 5xx, 408/409, uleselig svar, delvis utført (kortgrensene satt, kanalene feilet), ubekreftet ekko og etterkontroll som ikke stemmer: reservasjonen står som `unknown` og **teller** i vinduet for det seneste forsøket.
- Et nytt forsøk på nøyaktig samme endring gjenbruker raden (teller ikke to ganger). Et annet beløp er en ny reservasjon.
- En reservasjon uten utfall etter 5 minutter regnes som ukjent ved et nytt forsøk (prosessen døde).
- Et kortutkast med ukjent innsendingsutfall avklares som før (`FINANCE_D_CHAIN.md` §11); reservasjonen teller ut vinduet uansett.
- Det finnes ingen manuell frigivelse: en ukjent reservasjon teller til døgnet (og måneden) den står i er passert. Frys og lukking av kort er aldri begrenset av grensen.

## 5. Hva teller IKKE, og hva er utenfor

- **Taket begrenser hvor mye rammene kan øke i et vindu, ikke hvor mye som brukes etterpå.** Et dagsbudsjett eller en kortgrense som står, brukes videre i senere døgn og måneder uten å telle på nytt.
- Teller ikke: aktivering og opphevet frys av kort, kanaler (minibank/nett/kontaktløst), start/aktivering av kampanjer og annonser, bud og nøkkelord. Disse setter intet beløp.
- Utenfor grensen: `mcp_zapier`, `make`, `n8n` og andre kall uten beløp. Eierens bekreftede kall blokkeres ikke.
- Jarvis setter bare Wallesters **kjøpsgrenser** (`*_purchase`), ikke egne grenser for kontantuttak. Om kjøpsgrensen også gjelder uttak er ikke verifisert, så et kort med minibank på kan ha uttak som taket ikke dekker.
- Ved innsending bekreftes ikke grensene med en ny lesing: at Wallester anvender dem ved opprettelsen er ikke verifisert.
- Kortgrenser endret utenfor Jarvis er usynlige. Er en grense senket hos leverandøren, telles en senere heving i Jarvis for lavt. Annonsebudsjett leses ferskt og fanger endringer utenfor Jarvis.

## 6. Utrulling

1. Kjør migreringen (320, kun utvidende).
2. Publiser dagsgrense (og eventuelt månedsgrense) for **hver valuta** som kortene og annonsekontoene bruker, før api og worker startes på ny kode (eller straks etter). Imellom nektes alle kortinnsendinger og økninger; senking går. Kommandoene står i WPSECFIX28 §3.
3. Sett månedsgrensen med dag×31 i tankene: ett dagsbudsjett på 1 000 kr teller 31 000 kr i måneden.
4. Kort uten dag-, uke- eller månedsgrense må få en før innsending.

## 7. Rulle tilbake

Kode fra før pakken leser ikke tabellen; migreringen kan stå. Kortgrenser og annonsebudsjetter teller da ikke lenger mot grensen, utbetalinger teller som før (WPSECFIX28). Går du tilbake til kode fra før WPSECFIX28, følg WPSECFIX28 §7.

## 8. Data

`finance_payout_cap_reservations`: beløpsøkninger og rammer i minste enhet, mål (kort-id eller kampanje-/annonsesett-id), person, sesjon og utfall. RLS (tenant og minnerom). Slettes et minnerom, fjernes radene i det, og summen for inneværende døgn og måned blir tilsvarende lavere.

## 9. NOT VERIFIED

- Ingen kjøring mot Wallester, Google Ads, Meta, LinkedIn, TikTok eller på NAS; alt er bevist mot lokale falske leverandører og lokal Postgres.
- Enheten i Wallesters grensefelt (øre eller hovedenhet) er ikke verifisert mot leverandørdokumentasjon. Jarvis behandler dem som minste enhet, som resten av koden. Tolker leverandøren dem som hovedenheter, er den reelle eksponeringen 100 ganger det som telles.
- Taket vurderes i kortets valuta. At Wallester belaster kortet i den valutaen (og ikke i kontoens) er ikke verifisert.
- TikToks sti og felt for budsjett er fortsatt uverifiserte (merket i verktøyet fra før).
