# WP-SECFIX21: brukerraden frigjøres først når turen er ferdig

Status: **BYGGET OG KOBLET (`WIRED`)**, ikke verifisert på NAS/host (`NOT VERIFIED`). Ingen flagg: gjelder fra utrulling. Én migrasjon (318, kun additiv), ingen nye avhengigheter.

## 1. Regelen

En brukermelding i samtalen får andre kanaler enn eierflatene (tale, Telegram, klokke) ikke med før turen den hører til er ferdig avgjort.

- Raden lagres merket «ikke ferdig avgjort» (`messages.turn_pending`) og frigjøres når turen er over (svar, hurtigkommando, «ny samtale», bakgrunnsjobb, råd, budsjettstopp, avslag, avbrudd og feil etter at nivået er avgjort). Ble turen begrenset, er raden da allerede merket `turn_restricted` (WP-SECFIX16).
- Ble turen avbrutt før nivået var avgjort (feil i minne, kontekst eller ruting, prosessen stoppet), eller kan raden ikke merkes eller frigjøres, blir merket stående. Eierflatene ser raden; andre kanaler gjør ikke det.
- Et svar der en annen turs uferdige rad var i konteksten, merkes `messages.unsettled_context`. Andre kanaler får ikke svaret. Merket arves ikke: senere svar merkes ikke fordi de har et slikt svar i konteksten. Begrensede rader (`restricted`, `turn_restricted`) arves som før.
- Minneuttrekket holdes på strengeste nivå (lokal behandling) når en uferdig rad er blant de fire radene foran meldingen.
- Eierflatene (web, API, desktop, mobil) ser det samme som før. Meldinger skrevet på samme kanal er synlige der, som for begrensede meldinger.

## 2. Følger å kjenne til

- På andre kanaler behandles et `unsettled_context`-svar som andre begrensede rader: meldingen rett foran holdes også tilbake, og så lenge svaret er blant de fire nyeste, holdes også meldingene etter det tilbake. Deretter vises senere meldinger igjen.
- Går to turer samtidig i samme samtale, merkes svaret i den turen som hadde den andres uferdige rad i historikken, vanligvis den som startet sist. Eksempel: en tale-tur venter, og web svarer imens. Web-svaret merkes; tale-svaret merkes ikke av den grunn.
- En rad som blir stående uferdig (for eksempel etter en omstart midt i en tur) skjules for andre kanaler. Så lenge den er blant de 20 nyeste radene i samtalen og turen har den i historikken, merkes hvert nytt svar `unsettled_context`. Deretter, eller etter «ny samtale», merkes nye svar ikke.
- Restrisiko: et senere svar som har et `unsettled_context`-svar i konteksten, men ikke den uferdige eller begrensede raden det bygde på, merkes ikke. Innhold som bare var begrenset på grunn av konteksten, kan da nå andre kanaler i andre ledd.
- Merkingen gjelder meldingene i samtalen. Avledet innhold utenfor samtalen følger egne regler og er ikke endret av denne pakken.
- Loggkoden `secfix21_turn_release_failed` betyr at merket ikke kunne fjernes (for eksempel databasefeil). Raden blir stående skjult; ingen handling er nødvendig utover å finne årsaken.
- Antall uferdige rader (kun lesing, utenom turer som pågår akkurat nå; merket finnes bare på brukerrader):
  `SELECT count(*) FROM messages WHERE turn_pending AND created_at < now() - interval '1 hour';`

## 3. Rollback

- Tilbakefør API-koden. Migrasjon 318 er additiv; eldre kode ignorerer kolonnene.
- Eldre kode leser ikke merkene. Skal rader og svar med merke fortsatt holdes unna andre kanaler etter tilbakeføringen, merk dem først (kjøres av databaseadministrator; `turn_restricted` er enveis, og eldre kode arver det til senere svar):
  `UPDATE messages SET turn_restricted = true WHERE turn_pending OR unsettled_context;`

## 4. Trinn på NAS-en (`NOT VERIFIED`)

1. Rull ut API (migrator-tjenesten kjører migrasjon 318). Voice Gateway er uendret.
2. Skriv noe ufarlig fra web, og spør om det fra tale eller Telegram etterpå: ferdige, vanlige meldinger fra web skal fortsatt være med.
3. Kjør spørringen i punkt 2 etter noen dager. Et tall over 0 betyr at turer er blitt avbrutt; sjekk loggen for `secfix21_turn_release_failed` og omstarter.
