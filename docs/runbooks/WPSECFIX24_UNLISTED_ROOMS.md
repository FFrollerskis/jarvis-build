# WP-SECFIX24: sletting dekker alle rom, også rom uten `memory_spaces`-rad

## Hva er bygget (WIRED)

`ErasureService` (forhåndsvisning, utførelse og gjenanvendelse etter gjenoppretting) går nå gjennom alle rom, ikke bare rommene tenanten har en `memory_spaces`-rad for. Ingen romskopet tabell har fremmednøkkel til katalogen, og en tenant
får normalt rad bare for noen av rommene. Hva hvert omfang dekker står i `docs/DATA_ERASURE.md` §3.

- `tenant`: hvert rom, ett per RLS-kontekst; grafens entiteter til slutt, etter lenkene i alle rom.
- `person`, `knowledge_document`, `knowledge_source`: rommene med rad som før (uten `health` samlet, `health` for seg), deretter hvert rom uten rad, alene.
- `memory_space`: uendret (rommet oppgis eksplisitt).
- Strukturvakt: `modules/erasure/test/d395-erasure-coverage.test.ts` blokk D feiler når en ny romskopet tabell verken står i per-rom-planen eller i en begrunnet unntaksliste.

## Flagg

Ingen. Endringen gjelder alltid.

## Eierhandlinger

Ingen for selve utrullingen (ingen migrasjon, ingen konfigurasjon). En tenant-, person- eller kunnskapssletting som ble utført FØR denne endringen kan ha latt rader ligge i rom uten rad. Vil du være sikker på at de er borte, kjør den samme slettingen
på nytt med en NY `request_id`: forhåndsvisningen viser hva som gjenstår (0 betyr ingenting), og utførelsen fjerner det.

## `NOT VERIFIED`

Ikke kjørt på NAS-en eller mot produksjonsdata. Bevist mot innebygd Postgres med de ekte migrasjonene og syntetiske data (`modules/erasure/test/wpsecfix24-unlisted-rooms-db.test.ts`).

## Rollback

Ren kodeendring: revert commitene (ingen skjema- eller datamigrering). Allerede utførte slettinger kan ikke angres.
