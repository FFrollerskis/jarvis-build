# WP-SECFIX21: brukerraden frigjøres først når turen er ferdig

Status: **BYGGET OG KOBLET (`WIRED`)**, ikke verifisert på NAS/host (`NOT VERIFIED`). Ingen flagg: gjelder fra utrulling. Én migrasjon (318, kun additiv), ingen nye avhengigheter.

## 1. Regelen

En brukermelding i samtalen får andre kanaler enn eierflatene (tale, Telegram, klokke) ikke med før turen den hører til er ferdig avgjort.

- Raden lagres merket «ikke ferdig avgjort» (`messages.turn_pending`) og frigjøres når turen er over (svar, hurtigkommando, «ny samtale», bakgrunnsjobb, råd, budsjettstopp, avslag, avbrudd og feil etter at nivået er avgjort). Ble turen begrenset, er raden da allerede merket `turn_restricted` (WP-SECFIX16).
- Ble turen avbrutt før nivået var avgjort (feil i minne, kontekst eller ruting, prosessen stoppet), eller kan raden ikke merkes eller frigjøres, blir merket stående. Eierflatene ser raden; andre kanaler gjør ikke det.
- Eierflatene (web, API, desktop, mobil) er uendret. Meldinger skrevet på samme kanal er synlige der, som for begrensede meldinger.
- Et svar gitt med en annen turs uferdige rad i konteksten merkes `turn_restricted`, og minneuttrekket av turen holdes på strengeste nivå (lokal behandling).

## 2. Følger å kjenne til

- En rad som ble stående uferdig (for eksempel etter en omstart midt i en tur) oppfører seg som en begrenset rad: svar gitt med den i konteksten vises ikke på andre kanaler før eieren skriver «ny samtale».
- Går to turer samtidig i samme samtale (for eksempel tale mens en web-tur pågår), merkes svaret i den seneste turen også om den første ender ubegrenset. Det vises da ikke på andre kanaler.
- Loggkoden `secfix21_turn_release_failed` betyr at merket ikke kunne fjernes (for eksempel databasefeil). Raden blir stående skjult; ingen handling er nødvendig utover å finne årsaken.
- Antall uferdige rader (kun lesing, utenom turer som pågår akkurat nå):
  `SELECT count(*) FROM messages WHERE turn_pending AND created_at < now() - interval '1 hour';`

## 3. Rollback

- Tilbakefør API-koden. Migrasjon 318 er additiv; eldre kode ignorerer kolonnen.
- Eldre kode leser ikke merket. Skal rader som står uferdige fortsatt holdes unna andre kanaler etter tilbakeføringen, merk dem først (kjøres av databaseadministrator; `turn_restricted` er enveis):
  `UPDATE messages SET turn_restricted = true WHERE turn_pending;`

## 4. Trinn på NAS-en (`NOT VERIFIED`)

1. Rull ut API (migrator-tjenesten kjører migrasjon 318). Voice Gateway er uendret.
2. Skriv noe ufarlig fra web, og spør om det fra tale eller Telegram etterpå: ferdige, vanlige meldinger fra web skal fortsatt være med.
3. Kjør spørringen i punkt 2 etter noen dager. Et tall over 0 betyr at turer er blitt avbrutt; sjekk loggen for `secfix21_turn_release_failed` og omstarter.
