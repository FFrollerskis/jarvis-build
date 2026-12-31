# WP-SECDEPS: sikkerhetsoppdatering av avhengigheter

Kort oppdatering som fjerner kjente sikkerhetsfunn i avhengighetene og legger en nestingsgrense på JSON-innhold. Ingen migrasjoner, ingen nye flagg og ingen nye `.env`-verdier.

## Hva som er endret

| Pakke | Fra | Til | I produksjonsbildene |
|---|---|---|---|
| `ws` | 8.21.3 | 8.23.4 | ja, brukes kun av `apps/voice-gateway` (`WIRED`) |
| `vite` | 7.3.6 | 7.3.8 | nei |
| `cross-spawn` | 7.0.6 | 7.1.2 | nei |
| `js-yaml` | 4.3.1 | 4.3.3 | nei |
| `brace-expansion` | 1.1.18 / 5.0.9 | 1.1.22 / 5.1.6 | nei |
| `source-map-js` | 1.2.1 | 1.3.0 | nei |
| `semver` | 7.8.5 | 7.8.6 | nei |

- 8.23.4 er laveste 8.x-versjon av `ws` som retter alle høy-alvorlige funn mot 8.21.3. Låsfilen inneholder ingen andre kopier av `ws`.
- `pnpm-lock.yaml` er løst med pnpm 9.15.9 (repoets `packageManager`). Kun pakkene i tabellen er endret.
- `ops/security/test/dependency-floor.test.mjs` feiler hvis låsfilen igjen løser `ws` under laveste rettede versjon for hovedlinjen (8.23.4, 7.5.16, 6.2.9, 5.2.10). En annen hovedlinje avvises til noen har vurdert den.
  Testen gjør ingen registeroppslag: et nytt sikkerhetsråd må heve gulvet for hånd.

## Nestingsgrense (64 nivåer)

Grensen sjekkes før noe skjema ser innholdet, uten rekursjon, og er den samme som ekspertregisteret allerede bruker.

- API-ets JSON-kropper (`readJsonBody`): dypere enn 64 gir `400 payload_too_deep`.
- Verktøyargumenter fra modellsvar (`validateToolArgs` i verktøyløkken): dypere enn 64 utføres ikke, og modellen får `INVALID_ARGUMENTS:too_deep`.

Vanlige forespørsler bruker noen få nivåer.

## zod (ikke oppgradert)

zod 3.25.76 har ett høy-alvorlig funn om høy minnebruk ved parsing av store lister, og det finnes ingen retting i 3.x. `.max()` på et skjema begrenser ikke arbeidet. Tiltaket er derfor at innholdet er begrenset før zod ser det:

| Inngang | Grense før parsing | Parses med zod |
|---|---|---|
| HTTP-API, vanlige ruter | 64 KiB (noen ruter lavere) og 64 nivåer | ja, bl.a. parametrene til verktøykall |
| Webhooks (finans, bruk, kommunikasjon) | 256 KiB til 4 MiB | nei |
| Modellvideresending for jobbkjøreren | 8 MiB | nei |
| Bildeopplasting | ca. 7 MB | nei (ingen lister) |
| Voice Gateway, meldinger fra klient | 64 KiB | nei |
| Browser Gateway | 64 KiB | nei |
| Modellsvar, inkl. verktøyargumenter | `max_tokens` på kallet (opptil 8192); verktøyargumenter også 64 nivåer | ja, noen steder |
| Innlogging (OIDC) | svaret maks 128 KiB; signaturen sjekkes og `amr` begrenses til 16 før zod | ja |
| Ekspertpakker (eierens CLI) | 2 MiB per pakke, og strukturell forhåndssjekk (5000 elementer per liste, 500 000 noder, dybde 64) | ja |

Målt på byggemaskinen ved grensen på 64 KiB, med nestingsgrensen på plass (syntetisk innhold): enkelte skjemaformer bruker opptil ca. 100 MB midlertidig minne og opptil ca. 1 s per parsing under last. Verktøyporten forkaster feilobjektet og gir kun koden
`invalid_parameters` videre. Ingen ubegrenset vei er funnet.

Eierens ekspert-CLI kan bruke vesentlig mer minne enn dette på store eval-innsendinger. Den kjøres bare på eierens maskin, ikke i serveren.

**Forbehold for framtidig arbeid:** en ny inngang som parser eksternt innhold med zod må ha en bytegrense (som de over) og gjennom nestingsgrensen, eller telle elementene før parsing. Ingen automatisk vakt håndhever dette.

## Utsatt (`DEFERRED`)

Disse krever ny hovedversjon og gjelder utviklings- og testverktøy, unntatt zod:

- `vitest` og `@vitest/mocker` 3 til 4, og `tinypool` 1 til 2 (følger `vitest`).
- `minimatch` 10 til 11.
- `zod` 3 til 4 (stor migrering i mange moduler).

Utsatt i tillegg: en antallsgrense før parsing for de bredeste skjemaene (i dag begrenset av bytegrensen).

## Eierhandlinger

1. Godkjenn endringen: avhengighetsporten (EV-7) regner enhver avhengighetsendring som klasse E2 (eier-godkjenning).
2. Etter merge, på NAS-en: følg punkt 0 til 2 i [NAS_UPDATE_HF1_HF2.md](NAS_UPDATE_HF1_HF2.md) (backup, `git pull`, `up -d --build`; begge compose-filene hvis backup-statuseksporten er på). API-, Browser Gateway- og Voice
   Gateway-bildene installerer alle arbeidsområdets produksjonsavhengigheter, så alle bygges på nytt.
3. Kontroller versjonen:

```
sudo docker compose --env-file .env -f infra/local/docker-compose.yml exec voice-gateway ls node_modules/.pnpm | grep '^ws@'
```

   Forventet: kun `ws@8.23.4`.
4. Gjør en kort talesamtale og bekreft at svaret kommer.

## Ikke verifisert (`NOT VERIFIED`)

- Docker-bildene er ikke bygget, og ingenting er kjørt på NAS-en.
- Ingen kjøring mot ekte taleleverandører.
- `playwright-core` har en innebygd kopi av `ws` (8.21.0) som ikke vises i låsfilen og ikke er oppdatert. Den brukes ikke til noen forbindelse her: Browser Gateway starter nettleseren selv og styrer den over en pipe.
  Andre innebygde kopier i andre pakker er ikke kartlagt.
- zod-målingen gjelder de skjemaformene som ble prøvd, ikke ethvert framtidig skjema.

## Tilbakerulling

`git checkout <commit fra før oppdateringen>` og samme `up -d --build`. Ingen migrasjoner å reversere. Tilbakerulling henter også tilbake den gamle `ws`-versjonen med funnene og fjerner nestingsgrensen.
