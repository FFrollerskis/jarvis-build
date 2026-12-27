# WP-JX3a: forpliktelsesmotoren (`jx.commitments`)

**Status:** del a1 (kjernen) er `BUILT_UNWIRED`. Det finnes ikke noe flagg, ingen rute, ingen verktøy og ingen jobb, og ingen app eller annen
modul importerer pakken (`modules/commitments/test/wpjx3a-importgraph.test.ts`). Alt mot NAS og ekte data er `NOT VERIFIED`.

Motoren eier tilstand og ansvar for forpliktelser og påminnelser. Minnet forklarer og er en kilde. Det finnes bare én slik motor
(`PROGRAM_CONFLICTS` PCF-5-03); de eksisterende tabellene blir kilder og projeksjoner.

## 1. Hva som er koblet og hva som ikke er det

**Koblet (virker uten at motoren brukes):** migrasjon 220 kjøres sammen med de andre migrasjonene; erasure sletter de fire tabellene (rom, person,
tenant, også rom uten `memory_spaces`-rad; personsletting beholder virksomhetens forpliktelser, og planen sier det); behandlingsoversikten, hemmelighetssink-vakten og MC8b-registrene dekker tabellene og lesingene; hendelsestypene `CommitmentClosed` og
`ReminderMissed` er registrert i DX1-registeret (`contract_only`).

**Ikke koblet:** ingen kaller tjenesten (hverken API, verktøy eller jobb); ingen kildesynk og ingen import; ingen påminnelser, leveringsposter eller
push; ingen hendelser sendes (publiser-porten gjør ingenting, og ingen komposisjon injiserer en utgiver).

## 2. Tabeller (migrasjon 220)

| Tabell | Innhold | Regler |
|---|---|---|
| `commitment_items` | Sannhetsraden: tittel, frist, tilstand, prioritet, opphav og konfidens, emne, eier, versjon | Identitet uforanderlig; runtime-rollen kan bare oppdatere forløpsfeltene (tilstand, frist, utsettelse, lukkegrunn, versjon), så tittel og sensitivitet kan ikke endres uten historikk; terminal rad kan bare få historikk; tittelen 1-300 tegn |
| `commitment_events` | Append-only historikk: fra/til, hendelsestype, aktør, kanal, årsakskode, idempotensnøkkel, sekvens | UPDATE alltid avvist; DELETE bare i en slettetransaksjon; TRUNCATE avvist; ingen fritekst |
| `commitment_source_links` | Kildelenker (type, id, rolle `state_source`/`provenance`, projeksjonsstatus) | Minne er aldri tilstandskilde; høyst én tilstandskilde per forpliktelse; runtime-rollen kan bare oppdatere projeksjonsfeltene (en lenke kan aldri pekes om); a1 skriver ingen lenker |
| `commitment_command_keys` | Svaret hver idempotensnøkkel har fått (`applied` eller `already_done`): tilstand, versjon, request-digest, aktør, kanal | Unik nøkkel per tenant; append-only som historikken |

Alle fire er `ORG_OWNED`, har `FORCE ROW LEVEL SECURITY` med tenant-policy (USING og WITH CHECK) og en `RESTRICTIVE` memory-space-policy, og runtime-rollen
har bare de rettighetene den trenger. En tilstands- eller versjonsendring uten tilhørende hendelse i samme transaksjon avvises ved commit (også
om tenant- eller romkonteksten byttes før commit), og en ulovlig overgang avvises av en CHECK selv om koden skulle feile. Identiteten, også eieren,
er uforanderlig. Avgrensning: en forbindelse med fri SQL kan selv sette slette-GUC-en.

## 3. Tilstandsmaskin og kommandoer

Ni tilstander. `completed` og `cancelled` er terminale; det finnes ingen gjenåpning.

| Fra | Lovlige tilstandsskift |
|---|---|
| `pending` | `scheduled`, `completed`, `cancelled` |
| `scheduled` | `triggered`, `snoozed`, `failed`, `completed`, `cancelled` |
| `triggered` | `delivered`, `failed`, `snoozed`, `completed`, `cancelled` |
| `delivered` | `acknowledged`, `snoozed`, `scheduled`, `completed`, `cancelled` |
| `acknowledged` | `scheduled`, `snoozed`, `completed`, `cancelled` |
| `snoozed` | `scheduled`, `completed`, `cancelled` |
| `failed` | `scheduled`, `completed`, `cancelled` |

Hendelser uten tilstandsskift (`s>s`) finnes for ny frist, ny utsettelsestid, leveringsutfall og kildehendelser. Den fullstendige, lukkede listen over
`fra>til:hendelsestype` er `COMMITMENT_TRANSITIONS` i `modules/commitments/src/contract.ts`; DB-CHECK-en har nøyaktig samme liste (en test
sammenligner dem, og prøver hele kryssproduktet). Tilbake til `scheduled` er en ny forekomst.

| Kommando | Hvem kan gi den |
|---|---|
| `create`, `schedule` | eier, system, kildesynk |
| `markTriggered`, `markDelivered`, `markFailed` | system |
| `acknowledge`, `snooze` | eier |
| `complete`, `cancel` | eier, kildesynk |

- **Idempotens:** hver kommando har en `idempotency_key`, unik per tenant. Samme nøkkel og samme forespørsel gir samme svar uten ny rad (også fra en
  annen kanal); samme nøkkel med annet innhold gir `idempotency_key_reused`. Står forpliktelsen allerede i måltilstanden, er svaret `already_done` og
  ingen hendelse skrives, men nøkkelen og svaret huskes: samme nøkkel utføres aldri senere. Et **avslag** huskes ikke, så samme forespørsel kan lykkes
  senere. **Regel for kallere:** ny nøkkel per eierhandling, og aldri automatisk retry av et avslag (en gjentakelse kunne da bli utført senere, i en
  annen tilstand enn den eieren så).
- **Avslag** er faste koder, aldri tekst fra inndata: `invalid_input`, `invalid_context`, `actor_not_allowed`, `space_not_authorized`, `not_found`,
  `illegal_transition`, `commitment_terminal`, `idempotency_key_reused`, `title_contains_secret`, `invalid_time`.
  En uventet databasefeil ved skriving kastes som `CommitmentStorageError` med bare SQLSTATE og betingelsesnavn (driverfeilen kan bære hele raden, med tittelen).
- **Grenser:** utsettelse høyst 366 døgn fram; lister 100 som standard og høyst 200.
- **Hemmeligheter:** tittelen skannes og avvises (`title_contains_secret`, aldri lagret redigert). Nøkkel, person-, referanse-, oppgave- og økt-id
  skannes også (`invalid_input`), fordi historikken ikke kan endres etterpå.
- **Revisjon:** hver endring får en rad i `audit_events` (`commitment_event`) i samme transaksjon, uten fritekst.

## 4. Lesemodeller

`get` og `listOpen` (åpne = ikke `completed`/`cancelled`). `listOpen` returnerer forpliktelsene gruppert på person, emne (person, kontakt, selskap,
prosjekt) og rom, i fast rekkefølge: frist (uten frist sist), prioritet, alder, id. Alltid i kallerens tenant og tillatte rom; helse-rommet bare
alene. Ukjent og «ikke din» gir samme `not_found`.

## 5. Hendelser

Etter commit får publiser-porten et utkast til `CommitmentClosed` (kun referanser, enum og tid). Feiler utgiveren, endres ikke utfallet; bare
feilnavnet logges. Standardutgiveren gjør ingenting. `ReminderMissed` er foreløpig bare kontrakt (a3).

## 6. Kilder og projeksjoner (retningen er låst; bygges i a2)

| Kilde | Til motoren | Fra motoren tilbake |
|---|---|---|
| `business_followups` (019) | `open` blir forpliktelse; lukket i kilden lukker i motoren. Rolle `state_source` | `complete`/`cancel` lukker oppfølgingen via port. Utsettelse og bekreftelse endrer ikke kilden |
| `business_open_loops` (020) | `open` blir forpliktelse (opphav fra deteksjonsmåten); `resolved` lukker (utfall `dismissed` gir `cancelled`); ny frist i kilden gir ny frist; en oppfølgings-speiling gir bare en `provenance`-lenke | `complete`/`cancel` løser løkken via port (`acted`/`dismissed`). Utsettelse flytter ikke løkkens frist |
| `comms_meeting_commitments` (119) | Kun `accepted`; med oppfølging: `provenance`-lenke, uten: egen forpliktelse. Teksten er ubetrodd data | Ingen |
| den gamle `commitments` (008, `core.memory`) | Lesende arvekilde med tørrkjøring og idempotent import (`open` til `pending`, `done` til `completed`, `cancelled` til `cancelled`), kilde `legacy_commitment` | Ingen; motoren skriver aldri dit |
| `memory_items.type = 'commitment'` | Bare lenketypen `memory_item` (proveniens), ingen innlesing | Ingen |

`finance_recurring_commitments` (`ua.finance`, gjentakende betalinger) er IKKE en kilde og berøres ikke av motoren.

## 7. Aktivering og tilbakerulling

a1 har ingenting å aktivere. Rekkefølgen for de senere delene er `JARVIS_COMMITMENTS=on` (a2), deretter `JARVIS_V2_PUSH_ENABLED=true` (finnes),
deretter `JARVIS_COMMITMENT_REMINDERS=on` (a3; virker bare sammen med det første). Hver aktivering er en navngitt eierbeslutning per fase med
eierens NAS-handling; det finnes ingen kodebryter.

**Tilbake:** slå av i motsatt rekkefølge. Uten `JARVIS_COMMITMENT_REMINDERS` får V2-pushen igjen sin gamle kandidatkilde; uten `JARVIS_COMMITMENTS`
er motoren ute av bruk. Dataene blir liggende. Migrasjon 220 rulles ikke tilbake (migrasjoner går bare framover).

## 8. DEFERRED

- a2: kildesynk, import fra den gamle tabellen, verktøy (lesing A; opprette, utsette, bekrefte B; fullføre og avbryte C), lenkeskriving, kobling bak
  `JARVIS_COMMITMENTS`.
- Krav til a2: (1) synken bruker **deterministiske** idempotensnøkler (utledet av kilden og kildens versjon eller `updated_at`, aldri en ny per runde):
  `already_done` skriver en nøkkelrad, så nye nøkler ville gitt vekst per runde og brutt «0 nye rader» ved uendret kilde. (2) Eier og kildelenke er
  uforanderlige, og en kilde kan bare lenkes én gang: en omfordeling i virksomhetsdomenet (`assignOpenLoop`) kan ikke speiles uten en ny hendelsestype
  og migrasjon. Det samme gjelder endret tittel eller sensitivitet i kilden.
- a3: påminnelser, leveringsposter, gjentakelse (`time` og `recurrence` evalueres; de seks andre utløsertypene får skjema og port), kandidatkilde
  for V2-pushen, `ReminderMissed`.
- Senere: uttrekk av eksplisitte løfter og presisjonsmåling (JX3b); HTTP-ruter, klientflater og Today-senteret (JX2a); deling mellom tenanter eller
  rom; samlet liste på tvers av tenanter; APNs/Watch (`BLOCKED_EXTERNAL`); utsending av hendelser til utboksen; gjenåpning; stille-time-unntak;
  eskalering til annen kanal; pensjonering av 008-tabellen.

## 9. NOT VERIFIED

Migrasjon 220 mot NAS-basen og ekte data, ytelse under last, all aktivering og alt mot eksterne tjenester. Tester kjører mot en lokal, innebygd
PostgreSQL 16 med alle migrasjoner (også oppå en base som har alle unntatt 220).

## 10. Tester

`modules/commitments/test/`: tilstandsmaskinen (`wpjx3a-machine`), skjemaet mot ekte Postgres (`wpjx3a-schema-db`), tjenesten
(`wpjx3a-service`), isolasjon i lesingene (`wpjx3a-retrieval-isolation`), importgrafen (`wpjx3a-importgraph`) og sletting (`wpjx3a-erasure`).
