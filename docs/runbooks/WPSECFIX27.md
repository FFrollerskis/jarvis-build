# WP-SECFIX27: turens nivå følger minneuttrekk og bakgrunnsjobber

Status: **BYGGET OG KOBLET (`WIRED`)**, ikke verifisert på NAS/host (`NOT VERIFIED`). Ingen flagg: gjelder fra utrulling. Ingen migrasjon, ingen nye avhengigheter.

## 1. Reglene

- **Minneuttrekket** holdes på strengeste nivå (lokal behandling) når utdraget av siste turer har en rad fra en begrenset tur (merket, turmerket, uferdig eller bygd på en annen turs uferdige rad), eller når en slik rad i gjeldende samtale ligger blant de fire radene foran meldingen. Gjelder alle kanaler, også eierflatene, med og uten begrenset-vakten. Er den lokale modellen nede, blir uttrekket borte; det går aldri til en skymodell.
- Etter «ny samtale» sendes radene bak grensen aldri. Nivået for dem følger samme regel som før (innholdet, vaktmerket og uferdige rader).
- **Det som lagres etter en slik tur:** kandidater som ikke fullt ut bygger på eierens egne ord i meldingen, lagres på strengeste minnenivå (`special`), og emne, nøkkelord og navn må være eierens ord. Modellens minneforslag i en tur med merket eller uferdig historikk følger samme regel.
- **Bakgrunnsjobber:** en jobb bestilt (direkte eller etter bekreftelseskort) i en tur med merket eller uferdig historikk husker dette (`history_origin` i jobbkontrakten). Leveringen lagres med tilsvarende merke, varselet er uten innhold, og andre kanaler enn eierflatene får ikke innholdet (jobbstatus, visninger, daglig oversikt). Leser en tur status eller resultat fra en slik jobb, merkes svaret på samme måte. Hurtigbanen «… i bakgrunnen» bruker bare eierens egne ord og er uendret.
- Eierflatene ser svar, historikk og jobbresultater som før.

## 2. Følger å kjenne til

- Etter en begrenset tur holdes uttrekket lokalt så lenge merkede rader følger med i samtalen, normalt til «ny samtale». Er den lokale modellen nede, lagres ingen nye minner fra de turene.
- Omskrivninger etter en slik tur kan lagres `special` og brukes da ikke i skyflatene.
- Skymodellen i chatten på eierflatene får fortsatt historikkradene slik WP-SECFIX16 bestemte; denne pakken endrer minneuttrekket og bakgrunnsjobbene, ikke chatten.
- Tilbakeføring: rull tilbake API-koden. Ingen data må ryddes. Eldre kode leser ikke `history_origin`; leveringer som alt er lagret, har merkene `turn_restricted`/`unsettled_context` som eldre kode leser.

## 3. Trinn på NAS-en (`NOT VERIFIED`)

1. Rull ut API. Ingen migrasjon.
2. Etter noen dagers bruk, se hvilke jobber som fikk et merke (kun lesing): `SELECT task_id, contract->'input'->'data'->>'history_origin' FROM tasks WHERE contract->'input'->'data' ? 'history_origin' ORDER BY created_at DESC LIMIT 5;`
3. For en slik jobb: varselet skal være uten innhold, tale og Telegram skal ikke lese opp resultatet, og web skal vise det som før.
