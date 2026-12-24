# WP-SENS1 - helse- og gjeldsutsagn i hverdagsspråk (D-378)

**Status: BYGGET og testet lokalt, IKKE VERIFISERT (`NOT VERIFIED`) på eierens NAS/host.** Ingen flagg, ingen migrasjon, ingen ny avhengighet, ingen endring i rutingen eller i hva nivåene betyr. Kun hva som gjenkjennes er utvidet.

## 1. Hva som er bygget

`modules/model-gateway/src/health-debt-patterns.ts` er rene ord- og frasemønstre (bokmål, nynorsk, engelsk; ingen modell eller nettverk) som `classifyContentSensitivity` bruker i tillegg til stikkordene. De kan kun **heve** nivået til `SECRET_RESTRICTED` (kun lokal modell):

- **Helse:** legemiddelnavn og -klasser, dosering og injeksjon, diagnose-fraser, sykdomsforkortelser (bare med sammenheng), prøver/henvisning/innleggelse, sykehusnavn i helsesammenheng, sykdom, plager og behandlinger (også sammensatte ord).
- **Gjeld og økonomi:** beløp som skyldes, betalingsproblemer og -krav, inndriving, lån og gjeld, og utsagn om egen trang økonomi.

De tvetydige ordene fra D-450 (skatt, konto, penger, økonomi, operasjon, behandling, abort) låser fortsatt ingenting alene. Teknisk bruk av helse-ord (helsesjekk, systemhelse) er uendret.

## 2. Hva det betyr i praksis

- Flere meldinger besvares av den lokale modellen. Historikk, verktøyresultater og kunnskapsutdrag med slik tekst holdes utenfor skykall, og nye minneelementer får nivået `special`.
- Strengeste regel vinner: enkelte uskyldige hverdagssetninger om helse eller gjeld blir også lokale.

## 3. Lagret minne (eiervalg)

Det nattlige `memory-resensitize-sweep` regner nivået på nytt med dagens mønstre. Standard er `report` (kun tellinger, `memory_resensitize_sweep_done`). Med `JARVIS_MEMORY_RESENSITIZE=apply` heves lagrede elementer (aldri senkes), med revisjonsspor per element (kun id og fra/til). Se tellingen i `report` før du velger `apply`.

## 4. `NOT VERIFIED`

- Legemiddellisten er ikke kontrollert mot et legemiddelregister.
- Hvor ofte mønstrene slår til i virkelig bruk er ikke målt; tallene i testene gjelder syntetiske korpus.
- Ingen kjøring på eierens NAS/host.

## 5. Tilbakerulling

Reverter commitene for WP-SENS1. Ingen skjema- eller dataendring kreves. Elementer som allerede er hevet av `apply` blir stående hevet (senkes ikke automatisk).

## 6. Tester

`modules/model-gateway/test/wpsens1-health-debt.test.ts` (positivt og negativt korpus, festesetninger per regel) med `test/support/wpsens1-corpus.ts` og `wpsens1-pins.ts`, og ytelsestesten i `test/q52-known-gaps.test.ts` (lineær tid på lange, fiendtlige tekster).
