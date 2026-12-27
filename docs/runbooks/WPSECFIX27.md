# WP-SECFIX27: turens nivå følger minneuttrekk og bakgrunnsjobber

Status: **BYGGET OG KOBLET (`WIRED`)**, ikke verifisert på NAS/host (`NOT VERIFIED`). Ingen flagg: gjelder fra utrulling. Ingen migrasjon, ingen nye avhengigheter.

## 1. Reglene

- **Minneuttrekket** holdes på strengeste nivå (lokal behandling) når en rad i gjeldende samtale blant de fire foran meldingen kommer fra en tur som selv er begrenset (spørsmålet merket eller uferdig, eller et vaktmerket svar). Gjelder alle kanaler, også eierflatene, med og uten begrenset-vakten. Er den lokale modellen nede, blir uttrekket borte; det går aldri til en skymodell.
- Et svar som bare har **arvet** merket (spørsmålet foran er umerket), sendes ikke med i uttrekket og holder det ikke lokalt. Teksten i det klassifiseres likevel etter innholdet, som annet uttrekket ikke får se.
- Etter «ny samtale» sendes radene bak grensen aldri. Nivået for dem følger samme regel som før (innholdet, vaktmerket og uferdige rader).
- **Det som lagres etter en slik tur:** kandidater som ikke fullt ut bygger på eierens egne ord i meldingen, lagres på strengeste minnenivå (`special`); emne, nøkkelord og navn må være eierens ord, og entitetstypen en av de definerte. Gjentar uttrekket et minne ordrett, heves det ikke av den grunn (er turen selv begrenset, heves det som før).
- **Modellens minneforslag** i en tur med merket eller uferdig historikk lagres `special`, med mindre eieren ba om det og både innholdet og emnet modellen foreslo er eierens egne ord. Et omskrevet forslag går ikke i karantene av den grunn.
- Gjentar forslaget et gjeldende minne ordrett (også et godkjent forslag), heves det ikke av historikken alene. Det heves som før når turen selv er begrenset, eller når eierens uttrykte ønske har et eget nivå. Et ventende forslag som motsier et minne, og gjentas, får fortsatt `special`.
- **Bakgrunnsjobber:** en jobb bestilt (direkte eller etter bekreftelseskort) i en tur med merket eller uferdig historikk husker dette (`history_origin` i jobbkontrakten). Leveringen lagres med tilsvarende merke, varselet er uten innhold, og andre kanaler enn eierflatene får ikke innholdet (jobbstatus, visninger, daglig oversikt). Leser en tur status eller resultat fra en slik jobb, merkes svaret på samme måte. Hurtigbanen «… i bakgrunnen» bruker bare eierens egne ord og er uendret.
- Eierflatene ser svar, historikk og jobbresultater som før.

## 2. Følger å kjenne til

- Etter en begrenset tur holdes uttrekket lokalt i den turen og de neste (så lenge en rad fra den er blant de fire foran meldingen); deretter er nivået normalt igjen. Er den lokale modellen nede, lagres ingen nye minner fra de turene.
- Kommandoene «status», selvdiagnosen, SLO-rapporten, kostnadsrapporten og verdirapporten regnes som begrensede turer (svarene kan bære AI-kost), så de gir samme pause. Det gjør også turen rett etter «ny samtale» når radene bak grensen holder chatten lokal.
- Med begrenset-vakten på (`JARVIS_RESTRICTED_CONTEXT_GUARD=on`) holder chatten seg lokal så lenge merkede rader er blant de siste meldingene (WP-N1, uendret), og uttrekket følger chatten.
- Modellens egne minneforslag og bakgrunnsjobber merkes fortsatt så lenge merkede rader følger med i historikken, også arvede, normalt til «ny samtale». Holdt radene bak grensen den første turen etterpå lokal, trengs en ny «ny samtale» senere.
- Arvede svar sendes ikke med i uttrekket, så der ser det bare eierens meldinger og uttrekket kan tolke korte svar («ja, gjør det») dårligere.
- Omskrivninger etter en slik tur kan lagres `special` og brukes da ikke i skyflatene.
- DEFERRED: uavklarte turer gir ikke samme gulv i alle veier som i minneuttrekket (følger «arves ikke»-regelen fra WP-SECFIX21).
- Et forslag som gjentar et ventende forslag med samme emne ordrett, hever heller ikke nivået bare av historikken (innholdet er allerede lagret på det nivået). Et motstridende ventende forslag (søsken) heves.
- Skymodellen i chatten på eierflatene får fortsatt historikkradene slik WP-SECFIX16 bestemte; denne pakken endrer minneuttrekket og bakgrunnsjobbene, ikke chatten.
- Tilbakeføring: rull tilbake API-koden. Ingen data må ryddes. Eldre kode leser ikke `history_origin`; leveringer som alt er lagret, har merkene `turn_restricted`/`unsettled_context` som eldre kode leser.

## 3. Trinn på NAS-en (`NOT VERIFIED`)

1. Rull ut API. Ingen migrasjon.
2. Etter noen dagers bruk, se hvilke jobber som fikk et merke (kun lesing): `SELECT task_id, contract->'input'->'data'->>'history_origin' FROM tasks WHERE contract->'input'->'data' ? 'history_origin' ORDER BY created_at DESC LIMIT 5;`
3. For en slik jobb: varselet skal være uten innhold, tale og Telegram skal ikke lese opp resultatet, og web skal vise det som før.
