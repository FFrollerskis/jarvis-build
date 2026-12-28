# WP-SECFIX26: vedlikeholdssveip og slettegrenser når rom mangler `memory_spaces`-rad

## Hva er bygget (WIRED)

1. **Vedlikeholdssveipene** går gjennom rommene med `memory_spaces`-rad OG rom uten rad som har rader i sveipets egne tabeller, ett rom per RLS-kontekst (`listSweepSpaces` i `modules/core/src/services/tenant-catalog.ts`). Gjelder:
   oppbevaring og omklassifisering av minner, vektor-gjenberegning, profiler, posisjons-oppbevaring og synsvedlikeholdet (oppbevaring, lett og full runde). Andre tenanter og rom uten relevante rader besøkes ikke.
   Innhentingssveipet for syn (`modules/vision/src/poller.ts`) er uendret.
2. **Sletting av ett minneområde** fullfører også når grafens entiteter deles med andre områder: entiteter andre områder fortsatt lenker til eller har relasjon til beholdes, resten slettes (også entiteter som ligger i et annet område, men bare dette brukte).
3. **Koblinger mellom rom** (kort, fast utgift, anskaffelse, eksperiment, variant og anbefaling → kampanje, fast utgift, betaling eller åpen sløyfe): skrivestiene avviser en kobling til en rad i et annet rom; koblinger som finnes fra før
   fjernes før målene slettes (`docs/DATA_ERASURE.md` §3).

## Flagg, tabeller, autoritet

Ingen nye flagg, ingen migrasjoner. Autoritet uendret: sletting er klasse D (`PolicyGateway`), RLS per rom, `health` aldri i samme kontekst som andre rom. Sveipenes egne brytere og retensjonsvalg er uendret.

## Endringer i oppførsel etter utrulling

- Første kjøring av minneoppbevaringen kan sammenfatte et etterslep i rom som ikke har vært besøkt før: hver dag med gamle samtaleminner gir ett modellkall (samme AI-budsjett og brytere som ellers).
- Omklassifiseringen behandler rommene med rad først innenfor tur-budsjettet.
- En kobling som nå avvises ved skriving gir samme feil som et ukjent mål (`campaign_not_found`, `payment_intent_not_found`, `finance_recurring_commitment_not_found`, `open_loop_not_found`, `experiment_campaign_not_found`).
- Kvitteringen og planen kan ha et nytt tall, `cross_room_links_removed` (pekere i rader som beholdes; teller ikke som slettede rader).

## Slik verifiserer du på NAS-en (`NOT VERIFIED`)

1. Bruk en testtenant. Aldri ekte data til testing.
2. Legg testdata (utløpt minne, gammel posisjonsmåling) i et rom uten `memory_spaces`-rad, og kjør neste sveip (eller vent på timeren): radene skal ryddes etter samme regler som i kjente rom.
3. Be om `erasure_plan` for `memory_space` i testtenanten, utfør `erase` med planens digest og kontroller at kvitteringen har de samme tallene.

## Eierhandlinger

Ingen for utrullingen.

## Kjente grenser (`DEFERRED`)

- CRM-kjernen (selskaper, kontakter, leads, muligheter, aktiviteter, oppfølginger, lead-vurderinger) og rene CRM-løkker slettes ikke i noe omfang, heller ikke `tenant`. Egen beslutning. (Endret av WP-SECFIX33: de slettes nå med minneområdet og tenanten, se `docs/runbooks/WPSECFIX33_CRM_ERASURE.md`.)
- Fremmednøklene har ingen rom-kolonne: en kobling lagt inn utenom skrivestiene (direkte i databasen) mellom andre tabeller kan få en sletting til å feile lukket (ingenting slettes).
- Vedlikehold i rom uten rad bygger på at sveipets tabeller har rader der; nye sveip må bruke `listSweepSpaces`.

## `NOT VERIFIED`

Ikke kjørt på NAS-en eller mot produksjonsdata. Bevist mot innebygd Postgres med de ekte migrasjonene og syntetiske data (`apps/api/test/wpsecfix26-sweep-room-coverage-db.test.ts`, `modules/erasure/test/wpsecfix26-shared-entities-db.test.ts`,
`modules/erasure/test/wpsecfix26-room-links-db.test.ts`).

## Rollback

Ren kodeendring: revert commitene (ingen skjema- eller datamigrering). Allerede utførte slettinger og oppryddinger kan ikke angres.
