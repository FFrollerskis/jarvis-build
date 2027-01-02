# WP-JX6a: identitetsprofil, tilstedeværelse og kapabilitetspåstander

Status: **DORMANT** (begge flagg AV). Ingenting er kjørt på NAS: **NOT VERIFIED**. Å slå noe på krever eierens navngitte D-beslutning og portene i `config/continuity/activation.json` (JX6: G01, G02, G06, G16, HF1-DOD-02).

## Hva som er bygget

| Del | Hva | Flagg |
| --- | --- | --- |
| Profil | Tabell `identity_profile_versions` (migrasjon 225): navn, rolle, oppdrag, verdier, arbeidsmåte. Append-only, én aktiv versjon pr tenant, tilbakerulling = ny versjon, FORCE RLS, hemmelighetsskann ved skriving, revisjonsrad pr ny versjon. Usynlige tegn (formattegn og ignorerbare kodepunkter, unntatt emoji-sammensetting) avvises. | `JARVIS_IDENTITY_PROFILE` |
| Tilstedeværelse | Ren funksjon over det verifiserte grantet (kanal, økt, samtale, enhet, rom, anlegg) og context-signalene (sted, møte, aktivitet). Ingen lagring. Samtale-id-en står kun i dataene, ikke i teksten. Verdier med usynlige tegn forkastes. | `JARVIS_PRESENCE` |
| Kapabilitetspåstander | Selvdiagnosen og statusverktøyene (`get_capability_status`, `get_connector_status`) presenterer aldri stanset, tilbakekalt, usunn, uprøvd eller ikke-tilkoblet kapabilitet som virksom. Alltid på (feilretting, ikke flagg). | ingen |

Profilen og tilstedeværelsen er **lesefelt i selvdiagnosen** og gir ingen rettigheter: ingen policy, ruting, verktøyvalg, jobb eller systemprompt leser dem. Profilteksten behandles som data: står den i et svar, er den merket som eierskrevet tekst, på én linje.

**Hvor de kan gå:** kun til eieren på kanaler som viser beskyttede data (web, skrivebord, API, mobil) og til en lokal modell. Aldri til en sky- eller ukjent modell, og aldri til Telegram, meldingsplattformer, tale eller klokke, uansett `JARVIS_RESTRICTED_CONTEXT_GUARD`. Der de utelates, er resten av diagnosen uendret (med vakten på holdes HELE diagnosen tilbake fra skyen, som før). Et svar som gjengir en profil eller kjent sted, møte, aktivitet, rom eller anlegg lagres `restricted` (kanal, økt, samtale og enhet alene merker ingenting): **så lenge det er blant de nylige meldingene holdes neste turer på lokal modell, eller går til skyen uten de meldingene**. «Ny samtale» løfter ikke dette (eksisterende låseregel, WP-SECFIX5b), og et minne hentet ut av en slik tur lagres `special`.

**Stanset betyr det gatewayen nekter**, handling for handling (`actionOwnerStop` i `modules/tool-gateway`), og teksten sier bare det: «verktøykall nektes» for tilkoblinger verktøy bruker, «kall i modellrutingen nektes» for modellleverandører. En handling der credential-referansen velges per kall telles for hver tilkobling referansen kan løse til, vurdert med den referansen. Dommen leser gatewayens egen `connector_ids_for`, med frysdekningen fra connector-registeret ([WPSECFIX35](WPSECFIX35.md)): en frys av en tilkobling vises derfor på alle handlinger med tilkoblingens referanse, og de dokumenterte unntakene vises som fortsatt tillatt. Teksten sier bare hva verktøykallene og modellrutingen nekter, aldri at ingenting bruker tilkoblingen (se samme runbook for hva en frys ellers gjør). «Stanset» står bare når hvert slikt kall nektes, ellers «delvis stanset» med det som fortsatt er tillatt. Et tilbakekall som ikke når alle lesere av referansen vises aldri som helt stanset (samme grunnlag som svaret på selve tilbakekallingen). **Sett ikke:** MC6a-organisasjonsfrys (tilkoblingsporten per organisasjon) leses ikke av diagnosen eller statusverktøyene, så en tilkobling som bare er sperret der vises uten stopp. Derfor er JX6-09 **PARTIAL**.

Begrenset: context-signalene (sted, møte, aktivitet) leses, men ingen produksjonsvei skriver dem ennå, så de står som «ukjent» i drift. Selvtilstanden leses ved hver forespørsel, men connectorhelse oppdateres bare ved bruk og i det daglige sveipet: kravet «à jour innen ett minutt» (JX6-10) er **PARTIAL**.

## Ruter (kun eier; finnes bare med `JARVIS_IDENTITY_PROFILE=on`)

Alle er `POST` med JSON-kropp og det vanlige grantet. Skriving krever step-up (signert enhet, eierkanal) og går gjennom organisasjonens skriveport for direkte skrivere (MC9): i en organisasjon uten skrivetilgang gir lagring og tilbakerulling `403 org_write_denied`, lesing virker.

| Rute | Kropp | Svar |
| --- | --- | --- |
| `/owner/identity-profile` | `{"action":"active"}` | `data.profile` (eller `null`) |
| `/owner/identity-profile` | `{"action":"history","limit":20}` (1-100) | `data.versions`, nyeste først |
| `/owner/identity-profile/write` | `{"action":"save","expected_version":N,"profile":{"name":"…","role":"…","mission":"…","values":"…","working_style":"…"}}` | `data.profile` |
| `/owner/identity-profile/write` | `{"action":"rollback","version":N,"confirm":true,"expected_version":M}` | `data.profile` (ny versjon) |

`expected_version` er valgfri: 0 betyr «ingen profil». Avvik gir `409 version_conflict` med `active_version`. Grenser (tegn): navn 80, rolle 200, oppdrag/verdier/arbeidsmåte 2000. Navn, rolle og oppdrag kreves. Hemmeligheter gir `400 secret_detected` og lagres ikke.

## Aktivering (eierens steg)

1. Eierens navngitte D-beslutning, og portene i `config/continuity/activation.json` er bestått.
2. Kjør migrasjon 225 (vanlig migreringsløp; `migrate`-containeren).
3. Sett `JARVIS_IDENTITY_PROFILE=on` og/eller `JARVIS_PRESENCE=on` i `.env` og start `api` på nytt. Kun eksakt `on` slår på; en ukjent verdi stopper oppstarten, og profil-flagget uten tabellen (migrasjon 225 mangler) stopper oppstarten.
4. Skriv første versjon med ruten `POST /owner/identity-profile/write` (`{"action":"save","expected_version":0,"profile":{…}}`; grant og step-up, se tabellen over; ingen skjermflate ennå). Spør så «er du frisk» eller «hva er galt med deg»: profilen står som «Hvem jeg er (profil v1, …)».

## Tilbakerulling

- Slå av flagget og start `api` på nytt: rutene, leserne og databasekallene forsvinner (identisk med før). Tabellen blir stående (additiv migrasjon) og gjør ingenting.
- Innhold: rull tilbake til en tidligere versjon (`rollback`), aldri ved å endre rader.
- Sletting: vanlig sletting av minneområdet `personal`, personen eller tenanten tar profilen (sletteplanen).

## Ikke verifisert / utsatt

- NOT VERIFIED: ingenting er kjørt mot NAS, ekte modell eller ekte enheter. Testene kjører mot innebygd Postgres og falske modeller.
- Utsatt: forslagsflyt for mål og arbeidsmåte (EV-15), skrivende context-signaler, egen «hvem er du»-rute, MC6a-organisasjonsfrys i selvdiagnosen og statusverktøyene, og eval av hva en modell påstår om egne evner (kun deterministiske tekster er vaktet).
