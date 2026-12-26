# WP-SECFIX23 - sletting på personomfang, slettinger etter gjenoppretting og godkjenning av minneforslag

**Status: BYGGET OG KOBLET (`WIRED`), IKKE VERIFISERT (`NOT VERIFIED`) på eierens NAS.** Testet mot ekte embedded Postgres og mot den ekte api-prosessen (systemflytene ME-05 og ME-06); gjenopprettingen i ME-05 bruker
ekte `pg_dump`/`pg_restore` og eier-CLI-en. Ingen nye flagg, ingen migrasjoner, ingen ny rute, jobb eller ekstern avhengighet (`@jarvis/watchdog` bruker nå `@jarvis/erasure` fra samme repo).

## 1. Hva er bygget

### Sletting på personomfang
`POST /owner/memory-data` (klasse D, `scope: "person"`) sletter alt gjenfinnbart om personen: minner med historikk og lenker, episoder, vektorer, sammendrag og profiler som bygger på personens minner, entiteter i grafen bare
personens minner brukte (med relasjonene deres), beslutninger og forpliktelser som kan spores til personens samtaler eller minner, samtalene (økter og meldinger), artefakter fra personens jobber, personens kontekst-,
helse-, posisjons-, syn-, familie- og situasjonsdata og private ekspertpakker. Innholdet i personens jobber tømmes (raden står igjen, telles som `tasks_content`).

- Planen lister nøyaktig det som slettes, og kvitteringen er den samme listen. Endres data mellom plan og bekreftelse, svarer ruten `409 plan_changed`.
- Det som BEHOLDES står i planen og i kvitteringen (`retained`) med begrunnelse: delte virksomhetsdata, kunnskapsdokumenter, beslutninger, forpliktelser og frister uten sporbar personkilde, jobbradene og
  verktøyjournalen, kildepekere, revisjon, kvitteringer, identitetsrader og sikkerhetskopier.
- Katalogversjonen er ny: en plandigest laget før oppdateringen godtas ikke (be om en ny plan).
- Øktene slettes: eieren må logge inn på nytt etterpå.
- Minneområde-omfanget beholder samtalene (økter og meldinger har ikke noe område); planen og kvitteringen sier det (`conversation_history`).

### Slettinger etter en gjenoppretting
- `BackupService.restore` krever valget `erasureLedger` (`database`, `backup` eller `none`), utfører fullførte slettinger som sikkerhetskopien ikke har, i restorens egen transaksjon, og registrerer det
  (`security.restore_erasures_reapplied`). Kan det ikke gjøres, rulles alt tilbake og restoren er ikke fullført.
- Sikkerhetskopien leser slettejournalen før dataene.
- For `pg_dump` (den planlagte NAS-kopien) finnes `modules/watchdog/scripts/reapply-erasures.ts`. Kommando, valg og exit-koder: `docs/DATA_ERASURE.md` §8.
- Samtidig rettet: den logiske restoren kunne ikke gjenopprette en base med minner eller dokumenter (genererte kolonner).

### Godkjenning av minneforslag
`approve_proposal` krever eierens skriftlige flate (`web`, `desktop`, `api`, `mobile`); tale, Telegram og andre kanaler får 403 og en revisjonsrad. `reject_proposal` er uendret (den gir ikke mer autoritet).

## 2. Eierens handlinger (NAS)

1. **Etter enhver gjenoppretting av `jarvis`-basen** (før api og worker startes): kjør `reapply-erasures` (`docs/DATA_ERASURE.md` §8). Appen skal ikke startes på en base der kommandoen ikke har gitt exit 0.
2. **Ta vare på den nyeste journalen.** Har du fortsatt den gamle basen, behold den under et annet navn på samme Postgres-server og bruk `--ledger-db <navnet>`. Har du bare en nyere logisk sikkerhetskopi, bruk
   `--ledger-backup <mappe>`. `--no-newer-ledger` er en uttrykkelig erklæring: slettinger gjort etter sikkerhetskopien kan da ha kommet tilbake og må utføres på nytt.
3. Slettepanelet: be om en ny plan etter oppdateringen før du bekrefter en sletting.

## 3. Ikke verifisert / kjente grenser

- `NOT VERIFIED`: gjenoppretting på NAS-en, kommandoen i `migrate`-containeren, og full katastrofe-restore til produksjon (ikke skriptet, se `docs/remediation/BACKUP_RESTORE_RUNBOOK.md`).
- Den logiske sikkerhetskopien (`BackupService`) har fortsatt ikke episoder, vektorer, profiler eller minnelenker. Den planlagte kopien (`pg_dump`) har alt.
- Slettinger gjort etter den nyeste journalen du har, kan ikke gjenanvendes.
- Personomfanget beholder det planen lister under «beholdes». Sletting på tenant-omfang tømmer ikke teksten i jobbradene (oppfølging).
- En bakgrunnsjobb som fortsatt kjører når slettingen utføres, kan tenkes å skrive et nytt artefakt etterpå (ikke testet).

## 4. Rollback

Reverter pakkens commits (ingen migrasjoner og ingen datakonvertering). En utført sletting kan ikke angres ved rollback; den kan bare hentes tilbake fra en sikkerhetskopi, og da uten gjenanvendelsen i §1 hvis
koden er reversert.
