# WPSECFIX34: kortgrenser og annonsebudsjetter i den samlede utbetalingsgrensen

Gjelder pakken WP-SECFIX34 (D-497). Bygger på WP-SECFIX28 ([WPSECFIX28_PAYOUT_CAP.md](WPSECFIX28_PAYOUT_CAP.md)). Ingen nytt flagg. Migrasjon 320. Ny konfigurasjon: `JARVIS_WALLESTER_AMOUNT_UNIT` (§6).

## 1. Hva som gjelder

- Utbetalingsgrensen (dag og eventuelt måned, per valuta) teller nå også **økt eksponering** fra:
  - periodegrensene på et Wallester-kort (`submit_card`, `update_spend_policy`);
  - budsjettet i Google Ads, Meta, LinkedIn og TikTok (`set_campaign_budget`, `set_ad_set_budget`, `set_campaign_daily_budget`).
- Samme lås, samme avslag, samme revisjon og samme behandling av ukjent utfall som for utbetalinger. Uten aktiv dagsgrense i valutaen nektes enhver økning.
- Senking av en kjent ramme krever ingen utbetalingsgrense og frigir ingenting. To unntak: uten beløpsenhet utenfor sandkassen nektes også senking av kortgrenser (§6), og et manuelt tilknyttet kort fra før pakken kan ikke senkes mens nødbryteren er på (§3).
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
- Kort: det laveste av det Jarvis har satt og fått bekreftet (reservasjonene) og leverandørens ekko. Et ubekreftet utfall kan bare senke dette grunnlaget, aldri lage det. Uten noen bekreftet reservasjon (et kort knyttet manuelt etter en uavklart innsending, `FINANCE_D_CHAIN.md` §11.3): ekkoet, ellers det innsendingen sendte.
- Kort sendt inn med pakken: uten ekko gjelder **det innsendingen sendte** (`submitted_policy`, lagret før kallet, så et uavklart utfall har det også), med den strengeste av ønsket og sendt. En endring gjort mens innsendingen pågikk (også under et avslått eller uavklart forsøk) ble aldri sendt og mistror ikke grunnlaget: et løft går først ut når eieren gjør endringen på nytt, en innstramming følger med neste push av samme del.
- Uavklart forsøk der leverandøren **ikke** har kortet (`FINANCE_D_CHAIN.md` §11.3 A.1): prosedyren fjerner `submitted_policy`, så bare det nye forsøket gjelder. Kontroller grensene i Wallesters portal etter ny innsending.
- Frigis det uten å fjerne grunnlaget, lagres **det laveste av de to** (strengeste grense, kanal på bare om den var på i begge), også om det nye forsøket lykkes: en senere push sender da de strengere verdiene. Et sikkert avslått forsøk lar det forrige grunnlaget stå.
- Kort fra før pakken (ingen lagret sendt policy): ekkoet, ellers ønsket policy når Jarvis selv fikk leverandørens svar på innsendingen (et manuelt tilknyttet kort har ikke det) og ingen endring er forsøkt siden (en endring inntil to minutter før innsendingen ble fullført regnes med), ellers **ukjent** (hele det nye teller). Det samme gjelder et felt uten ekko på et slikt kort: en grense fjernet før pakken kan fortsatt stå hos leverandøren.
- En grense Jarvis aldri har satt er «ikke satt» (ubegrenset), ikke null kroner. Å legge til en første grense på et ubegrenset kort er derfor en innstramming (teller 0).

Annonsebeløp oppgis i øre (1/100 av kontovalutaen) og regnes om til valutaens minste enhet: valutaer uten desimaler rundes opp, valutaer med tre desimaler ganges med 10. Uleselig kontovaluta nektes.

## 3. Endringer på et sendt kort

- Bare det eieren endrer sendes, pluss det leverandøren kjennes å ha. En ren kanal-endring sender bare sikkerhetsinnstillingene (`.../security`). En grense-endring sender grensene (`.../limits`), og sikkerhetsinnstillingene sendes med så lenge en sperret kanal ikke er **ekkoet som av** (eller en tillatt kanal mangler ekko). Etter innsendingen har ingen kanal ekko, så den første grense-endringen sender begge.
- **Høyst én push i luften per kort** (markør i raden, på tvers av api og worker, ingen DB-tilkobling holdt over leverandørkallet). En ny endring venter inntil 15 sekunder på den forrige og leser så fersk tilstand; er den fortsatt i luften, avslås endringen (`card_push_in_flight`). Markøren utløper etter 3 minutter, så en død prosess låser ikke kortet; en push som er blitt overtatt, skriver ikke policyen (raden blir `pending`). Frys, lukking og nødbryteren påvirkes ikke. Verktøykallet har selv 20 sekunders frist: går den ut under et leverandørkall etter lang venting, er utfallet ukjent (`pending`).
- **Ønsket policy får et løft først når leverandøren har bekreftet det.** Et avslått eller uavklart løft blir ikke liggende og sendes aldri på nytt av en senere endring. Et sikkert avslag setter feltene og statusen tilbake; et ukjent utfall beholder den strengeste verdien.
- **Kanal-ekko diktes aldri opp.** Mangler feltet i svaret, er kanalen ukjent (forrige verdi beholdes, og endringen er ubekreftet). Et forsøk på å slå på en kanal fjerner et tidligere «av»-ekko (settes tilbake når sikkerhetsinnstillingene sikkert ikke ble utført). **DEFERRED:** svarer leverandøren tomt på en «på»-endring, lagres påslaget ikke: neste grense-endring sender kanalen som av, og kjøp i den flagges. Det er strengere enn nødvendig og tas når svarformen er bekreftet (§6).
- Nettkjøp og kontantuttak flagges (`UNEXPECTED_ONLINE_PURCHASE`, `UNEXPECTED_CASH_WITHDRAWAL`) når kanalen er av, enten leverandøren har ekkoet det eller bare eieren har bedt om det.
- **`sync_state`:** hver push setter `pending` før kallet. `applied` krever at leverandøren har bekreftet både grensene som ble sendt og kanalene. En ren kanal-push gjenoppretter bare `applied` når raden var `applied` før den; den rydder aldri et uavklart utfall eller `rejected`. `rejected` settes bare ved et sikkert avslag (4xx unntatt 408/409 og 429) av selve grensene.
- **Delvis utført** (grensene satt, sikkerhetsinnstillingene avslått eller uavklart): grense-ekkoet lagres som anvendt, bekrefter det alle sendte grenser er reservasjonen bekreftet, og raden står `pending` (aldri `rejected`). Et sikkert avslag av sikkerhetsinnstillingene flagger `CARD_SPEND_POLICY_REJECTED` og revideres. Flagget fjernes av en bekreftet grense-push, eller av en bekreftet kanal-push når siste grenseutfall er bekreftet.
- En ren innstramming (lavere grense, kanal av) nektes aldri av taket eller nødbryteren.
- Nødbryteren nekter alt som kan løsne noe hos leverandøren, sammenlignet med det Jarvis vet (ikke med det som er forsøkt).
- **Gammelt kort med forsøkte, aldri bekreftede endringer:** Jarvis vet ikke hva leverandøren har. Der regnes enhver ny grense som en mulig heving (den veies, og med nødbryter på nektes den, også om den er lavere). Når sikkerhetsinnstillingene sendes (ved en kanal-endring, eller med en grense-endring så lenge en sperret kanal ikke er ekkoet som av), går de ukjente kanalene ut som **av**, også om eieren vil ha dem på: slå dem på igjen etterpå (veies av nødbryteren). Slå av kanaler eller frys kortet i stedet for å heve.
- **DEFERRED:** grensene på et manuelt tilknyttet kort fra før pakken (ingen lagret sendt policy og ingen `submitted`-hendelse) kan ikke senkes mens nødbryteren er på (uten nødbryter teller en senket dag-/uke-/månedsgrense som en ny ramme mot taket). **Frys kortet** i stedet: frys stoppes verken av nødbryteren eller taket.
- Grenser (også per kjøp) kan **ikke fjernes** på et sendt kort (`null` utelates i PATCH og grensen blir stående): endringen avslås uttrykkelig. Sett et høyere tall i stedet.

## 4. Avslag

| Melding | Betydning |
| --- | --- |
| `payout_cap_missing: ingen dagsgrense for <valuta> - endringen er ikke sendt` | publiser en dagsgrense i valutaen |
| `payout_cap_exceeded: utbetalingsgrensen for <valuta> er nådd - endringen ikke sendt` | vent til neste vindu eller hev grensen |
| `payout_cap_unreadable: utbetalingsgrensen kan ikke leses - ikke sendt` | databasefeil, uleselig valuta eller porten ikke koblet |
| `payout_cap_limit_required: sett en dag-, uke- eller månedsgrense på kortet` | kortet har ingen periodegrense: innsending, eller en endring som løsner kortet (eller der kortets gjeldende grenser er ukjente) |
| `payout_cap_limit_removal: grensen kan ikke fjernes - sett et høyere tall` | grenser på et sendt kort (dag, uke, måned, per kjøp) kan heves, ikke nulles |
| `wallester_amount_unit_missing: ingen grense sendt - kanalendring alene virker` | utenfor sandkassen: sett `JARVIS_WALLESTER_AMOUNT_UNIT` (§6) |
| `wallester_amount_unit_invalid: ingen grense sendt - kanalendring alene virker` | verdien må være `minor` eller `major` |
| `card_push_in_flight: endringen av dette kortet sendes akkurat nå, prøv igjen` | en tidligere endring av samme kort er ikke ferdig (§3) |

Ved avslag er ingenting reservert og ingen leverandør kalt. Connector-helsen røres ikke. Hvert avslag fra taket revideres som `finance.payout_cap_denied`, fra enheten som `finance.card_limit_unit_denied` (kode og hvilken rad; aldri beløp).

## 5. Utfallet

- Bare et entydig leverandøravslag (4xx unntatt 408/409, eller en feil bevist før sending) frigir reservasjonen.
- Tidsavbrudd, 5xx, 408/409, uleselig svar, delvis utført uten grense-ekko, manglende eller avvikende grense-ekko og etterkontroll som ikke stemmer: reservasjonen står som `unknown` og **teller** i vinduet for det seneste forsøket. Manglende kanal-ekko alene gjør ikke grensene uavklarte.
- Et nytt forsøk på nøyaktig samme endring gjenbruker raden (teller ikke to ganger). Et annet beløp er en ny reservasjon.
- En reservasjon uten utfall etter 5 minutter regnes som ukjent ved et nytt forsøk (prosessen døde).
- Et kortutkast med ukjent innsendingsutfall avklares som før (`FINANCE_D_CHAIN.md` §11); reservasjonen teller ut vinduet uansett.
- Det finnes ingen manuell frigivelse: en ukjent reservasjon teller til døgnet (og måneden) den står i er passert. Frys og lukking av kort er aldri begrenset av grensen.

## 6. Beløpsenheten hos Wallester

Enheten i Wallesters beløpsfelt er ikke verifisert mot leverandørdokumentasjon, så Jarvis gjetter den ikke ved skriving:

- `JARVIS_WALLESTER_AMOUNT_UNIT` = `minor` (heltall i øre/cent) eller `major` (desimaltall i hovedenheten, etter valutaens antall desimaler); store/små bokstaver og mellomrom godtas. Taket og databasen regner alltid i minste enhet; konverteringen skjer i transporten og webhook-leseren, begge veier.
- Uten verdi skrives grenser bare når `JARVIS_WALLESTER_ENVIRONMENT` er uttrykkelig `sandbox` (da brukes `minor`). Ellers, også uten miljøvariabel, nektes innsending av kort med grenser og enhver endring av grenser, også senking. Kanal-sperring, frys og lukking virker.
- En annen, ikke-tom verdi er **ugyldig**: verken skriving eller lesing av beløp. Saldo og synk feiler synlig (`amount_unit_invalid`), og webhook-hendelser med beløp lagres ikke, men ber leverandøren levere på nytt (ingen gjetting). Kanal-sperring, frys og lukking virker.
- Uten verdi **leses** beløp som `minor`. Bruker leverandøren hovedenheter, avvises desimalbeløp i webhooks, men hele tall leses 100 ganger for lavt i kort-transaksjonene (ikke i taket).
- Aktivering og opphevet frys gjør tidligere sendte grenser aktive. De er ikke gated av enheten: kontroller grensene på gamle kort i Wallesters portal før du aktiverer dem.

**Eierhandling: bekreft enheten i sandkassen, sett variabelen.**

1. Sett `JARVIS_WALLESTER_ENVIRONMENT=sandbox` med sandkasse-adresse og -nøkler, la `JARVIS_WALLESTER_AMOUNT_UNIT` stå tom, og start api og worker.
2. Publiser en dagsgrense i kortets valuta, lag et testkort med en gjenkjennelig månedsgrense (100,00 = `10000`) og send det inn.
3. Les grensen i Wallesters portal: **100,00** betyr `minor`; **10 000,00** betyr `major`.
4. Sett `JARVIS_WALLESTER_AMOUNT_UNIT` til det portalen viser, start på nytt, endre grensen på testkortet og kontroller i portalen.
5. **Svarformen:** slå også en kanal av på testkortet. Etter de to endringene skal kortets policy vise `sync_state = applied` (leverandøren ekkoet grensene fra `.../limits` og kanalene fra `.../security` i feltene Jarvis leser). Står den `pending`, gjør den ikke det: ikke gå i produksjon før det er avklart. Lukk testkortet.
6. I produksjon: `JARVIS_WALLESTER_ENVIRONMENT=production` og samme enhet, bare når **enheten og svarformen** er bekreftet i sandkassen, og produksjon bekreftet har samme kontrakt. Dette er et vilkår for produksjon.

## 7. Hva teller IKKE, og hva er utenfor

- **Taket begrenser hvor mye rammene kan øke i et vindu, ikke hvor mye som brukes etterpå.** Et dagsbudsjett eller en kortgrense som står, brukes videre i senere døgn og måneder uten å telle på nytt.
- Teller ikke: aktivering og opphevet frys av kort, kanaler (minibank/nett/kontaktløst), start/aktivering av kampanjer og annonser, **bud** (`set_ad_group_bid`, `set_ad_set_bid`: de setter et beløp per klikk/resultat, men budsjettet avgrenser utgiften) og nøkkelord.
- **Ikke dekket av taket:** SMS og anrop, bilde- og videogenerering, søke- og kart-API-er, bil-lading, automasjonsverktøyene `mcp_zapier`, `make` og `n8n` og andre kall som koster penger uten å oppgi et beløp. Eierens bekreftede kall blokkeres ikke.
- Jarvis setter bare Wallesters **kjøpsgrenser** (`*_purchase`), ikke egne grenser for kontantuttak. Om kjøpsgrensen også gjelder uttak er ikke verifisert, så et kort med minibank på kan ha uttak som taket ikke dekker.
- Ved innsending bekreftes ikke grensene med en ny lesing: at Wallester anvender dem ved opprettelsen er ikke verifisert.
- Kortgrenser endret utenfor Jarvis er usynlige. Er en grense senket hos leverandøren, telles en senere heving i Jarvis for lavt. Annonsebudsjett leses ferskt og fanger endringer utenfor Jarvis.

## 8. Utrulling

1. Kjør migreringen (320, kun utvidende: reservasjonstabellen og tre kolonner på `card_spend_policies`).
2. Publiser dagsgrense (og eventuelt månedsgrense) for **hver valuta** som kortene og annonsekontoene bruker, før api og worker startes på ny kode (eller straks etter). Imellom nektes alle kortinnsendinger og økninger; senking går (for Wallester-kort bare når beløpsenheten er satt eller miljøet er sandkasse, §6). Kommandoene står i WPSECFIX28 §3.
3. Sett månedsgrensen med dag×31 i tankene: ett dagsbudsjett på 1 000 kr teller 31 000 kr i måneden.
4. Kort uten dag-, uke- eller månedsgrense må få en før innsending.
5. Wallester: bekreft enheten og svarformen (§6). Uten enheten nekter en produksjonsoppsatt installasjon alle grenseskrivinger.

## 9. Rulle tilbake

Kode fra før pakken leser ikke tabellen; migreringen kan stå. Kortgrenser og annonsebudsjetter teller da ikke lenger mot grensen, utbetalinger teller som før (WPSECFIX28). Går du tilbake til kode fra før WPSECFIX28, følg WPSECFIX28 §7.

## 10. Data

`finance_payout_cap_reservations`: beløpsøkninger og rammer i minste enhet, mål (kort-id eller kampanje-/annonsesett-id), person, sesjon og utfall. RLS (tenant og minnerom). Slettes et minnerom, fjernes radene i det, og summen for inneværende døgn og måned blir tilsvarende lavere.

`card_spend_policies` får `inflight_marker`/`inflight_expires_at` (markøren i §3) og `submitted_policy` (grensene og kanalene innsendingen sender, i minste enhet, lagret før kallet). Ingen av dem vises i policyen kalleren får.

## 11. NOT VERIFIED

- Ingen kjøring mot Wallester, Google Ads, Meta, LinkedIn, TikTok eller på NAS; alt er bevist mot lokale falske leverandører og lokal Postgres.
- Enheten i Wallesters beløpsfelt (§6).
- Hva Wallester gjør med et utelatt felt i PATCH (antatt: feltet står urørt), og at PATCH er delvis oppdatering for både grenser og sikkerhetsinnstillinger. Jarvis har ikke noe lese-endepunkt for kortets grenser.
- Hvilke felt Wallester ekkoer i PATCH-svaret (vilkår før produksjon, §6). Uten dem står raden som `pending` og sikkerhetsinnstillingene sendes med hver grense-endring.
- En avbrutt PATCH (tidsavbrudd) kan bli utført hos leverandøren etter en senere bekreftet endring: PATCH har ingen versjon, så Jarvis viser da den senere verdien. Kontroller i portalen ved tvil.
- At et nytt innsendingsforsøk oppretter et nytt kort (og ikke svarer med kortet fra det forrige) er ikke verifisert. A.1 forutsetter at leverandøren virkelig ikke har kortet: tar sjekken feil og leverandøren svarer med det første kortet, kan grunnlaget bli for høyt, så kontroller grensene i portalen.
- Taket vurderes i kortets valuta. At Wallester belaster kortet i den valutaen (og ikke i kontoens) er ikke verifisert.
- TikToks sti og felt for budsjett er fortsatt uverifiserte (merket i verktøyet fra før).
