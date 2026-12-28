# WP-SECFIX24: sletting dekker alle rom, også rom uten `memory_spaces`-rad

## Hva er bygget (WIRED)

`ErasureService` (forhåndsvisning, utførelse og gjenanvendelse etter gjenoppretting) går nå gjennom alle rom, ikke bare rommene tenanten har en `memory_spaces`-rad for. Ingen romskopet tabell har fremmednøkkel til katalogen, og en tenant
får normalt rad bare for noen av rommene. Hva hvert omfang dekker står i `docs/DATA_ERASURE.md` §3.

- `tenant`: hvert rom, ett per RLS-kontekst (rommene med rad først); grafens entiteter til slutt, etter lenkene i alle rom.
- `person`, `knowledge_document`, `knowledge_source`: rommene med rad som før (uten `health` samlet, `health` for seg), deretter hvert rom uten rad, alene.
- `memory_space`: uendret (rommet oppgis eksplisitt).
- Strukturvakt: `modules/erasure/test/d395-erasure-coverage.test.ts` blokk D feiler når en ny romskopet tabell verken står i per-rom-planen eller i en begrunnet unntaksliste.

## Flagg

Ingen nye. Eierens slettevei (`POST /owner/memory-data`) finnes som før bare med `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on`; selve dekningen gjelder alltid, også ved gjenanvendelse etter gjenoppretting. Tabeller og migrasjoner: ingen.
Autoritet: uendret (klasse D, `PolicyGateway`, RLS per rom; `health` aldri i samme kontekst som andre rom).

## Slik verifiserer du på NAS-en (`NOT VERIFIED`)

1. Bruk en testtenant med data i et rom uten `memory_spaces`-rad (for eksempel helsemålinger uten `health`-rad). Aldri ekte data til testing.
2. Be om `erasure_plan` for `person` eller `tenant`: tallene skal omfatte radene i det rommet.
3. Utfør `erase` med planens digest: kvitteringen skal ha de samme tallene, og en ny `erasure_plan` skal gi 0 for alt unntatt `sessions` (økten du spør fra, teller med).

## Eierhandlinger

Ingen for selve utrullingen. En tenant- eller personsletting som ble utført FØR denne endringen, kan ha latt rader ligge i rom uten rad. Du kan kjøre den samme slettingen på nytt som en NY forespørsel (ny `idempotency_key`), men det er en ny, FULL
sletting, ikke en opprydding av rester: den sletter også alt i omfanget som er lagret ETTER den første slettingen. Kjør den bare hvis alt skal bort. Forhåndsvisningen viser alt som vil bli slettet; les den før du utfører.

## Kjente grenser (`DEFERRED`)

`docs/DATA_ERASURE.md` §10. (Grensen om delte entiteter i `memory_space`-omfanget er lukket av WP-SECFIX26, se `docs/runbooks/WPSECFIX26_ROOM_COVERAGE.md`.)

## `NOT VERIFIED`

Ikke kjørt på NAS-en eller mot produksjonsdata. Bevist mot innebygd Postgres med de ekte migrasjonene og syntetiske data (`modules/erasure/test/wpsecfix24-unlisted-rooms-db.test.ts`).

## Rollback

Ren kodeendring: revert commitene (ingen skjema- eller datamigrering). Allerede utførte slettinger kan ikke angres.
