# WP-SECFIX23 - sletting på personomfang, slettinger etter gjenoppretting og godkjenning av minneforslag

**Status: BYGGET OG KOBLET (`WIRED`), IKKE VERIFISERT (`NOT VERIFIED`) på eierens NAS.** Testet mot ekte embedded Postgres og mot den ekte api-prosessen (systemflytene ME-05 og ME-06); gjenopprettingen i ME-05 bruker
ekte `pg_dump`/`pg_restore`, den ekte `migrate`-inngangen og eier-CLI-en. Ingen nye flagg, ingen ny rute, jobb eller ekstern avhengighet (`@jarvis/watchdog` bruker nå `@jarvis/erasure` fra samme repo). Én migrasjon:
317 (`erasure_requests.retained` og plattformtabellen `database_registration`).

## 1. Hva er bygget

### Sletting på personomfang
`POST /owner/memory-data` (klasse D, `scope: "person"`) sletter alt gjenfinnbart om personen: minner med historikk og lenker, episoder, vektorer, sammendrag og profiler som bygger på personens minner, entiteter i grafen bare
personens minner brukte (med relasjonene deres), beslutninger og forpliktelser som kan spores til personens samtaler eller minner, samtalene (økter og meldinger), artefakter fra personens jobber, personens egne mål,
beslutninger, risikoer og scenarier utenfor virksomhetsrommene, det personen la til eller opprettet i familiesirkelen, personens kontekst-, helse-, posisjons-, syn-, familie- og situasjonsdata og private ekspertpakker.
Innholdet i personens jobber, i bekreftelseskort og i selvendringsforespørsler tømmes (radene står igjen).

- Planen lister nøyaktig det som slettes og tømmes, og kvitteringen er den samme listen. Endres data mellom plan og bekreftelse, svarer ruten `409 plan_changed`.
- Et dagssammendrag erstatter minnene det bygger på: når sammendraget slettes, gjøres andres konsoliderte minner i det aktive igjen (planen viser dem som `restored`). Et konsolidert faktum eieren senere har glemt, gjøres
  aldri aktivt igjen. Et felles mål uten eier utenfor virksomhetsrommene slettes med alle nøkkelresultatene.
- Delte rom (`business`, `project`, `shared`, `home`): motstridende fakta fra to personer merkes på begge radene, og «glem» uten egen rad merker den andres faktum uten å ugyldiggjøre det (`docs/DATA_ERASURE.md` §3).
- Bekreftelseskort som fortsatt ventet på svar utløper.
- Det som BEHOLDES står i planen og i kvitteringen (`retained`) med begrunnelse: delte virksomhetsdata (også mål, beslutninger, risikoer og scenarier i virksomhetsrommene), kunnskapsdokumenter, beslutninger,
  forpliktelser og frister uten sporbar personkilde, jobbradene og verktøyjournalen, kildepekere, revisjon (også AI-rådets spørsmål og svar i `events`), kvitteringer, identitetsrader og sikkerhetskopier. En gjentatt
  forespørsel viser listen slik den ble lagret da slettingen ble utført.
- Skriving som pågår mens slettingen utføres, holdes utenfor (lås per tenant og slettemerke, `docs/DATA_ERASURE.md` §11): den kommer enten før slettingen eller etter den, og en skriving som bygger på innhold lest før
  slettingen, lagres ikke.
- Katalogversjonen er ny: en plandigest laget før oppdateringen godtas ikke (be om en ny plan).
- Øktene slettes: eieren må logge inn på nytt etterpå.
- Minneområde-omfanget beholder samtalene (økter og meldinger har ikke noe område); planen og kvitteringen sier det (`conversation_history`).

### Slettinger etter en gjenoppretting
- `BackupService.restore` krever valget `erasureLedger` (`database`, `backup` eller `none`), utfører fullførte slettinger som sikkerhetskopien ikke har, i restorens egen transaksjon, og registrerer det
  (`security.restore_erasures_reapplied`). Kan det ikke gjøres, rulles alt tilbake og restoren er ikke fullført.
- Sikkerhetskopien leser slettejournalen før dataene.
- For `pg_dump` (den planlagte NAS-kopien): `migrate` registrerer hvilken klynge og database den kjører mot, og stopper med `restored_database_not_registered` på en ny database eller klynge (api og worker venter på
  `migrate`) til `modules/watchdog/scripts/reapply-erasures.ts` har gjennomført slettingene og registrert basen. Journalen må inneholde den gjenopprettede basens nyeste revisjonsrad og ha minst én nyere.
  Rekkefølge, kommandoer, valg, exit-koder og grensene: `docs/DATA_ERASURE.md` §8.
- Samtidig rettet: den logiske restoren kunne ikke gjenopprette en base med minner eller dokumenter (genererte kolonner).

### Godkjenning av minneforslag
`approve_proposal` krever eierens skriftlige flate (`web`, `desktop`, `api`, `mobile`); tale, Telegram og andre kanaler får 403 og en revisjonsrad. `reject_proposal` er uendret (den gir ikke mer autoritet).

## 2. Eierens handlinger (NAS)

1. **Etter enhver gjenoppretting av `jarvis`-basen** (før api og worker startes): `migrate` (forventet feil på en ny database), så `reapply-erasures`, så `up -d` (kommandoene i `docs/DATA_ERASURE.md` §8). Trinnet med
   `reapply-erasures` gjelder også når `migrate` lykkes (gjenoppretting over samme database, fysisk kopi og dump fra før migrasjon 317 oppdages ikke).
2. **Ta vare på den nyeste journalen.** Har du fortsatt den gamle basen, behold den under et annet navn på samme Postgres-server og bruk `--ledger-db <navnet>`. Har du bare en nyere logisk sikkerhetskopi, bruk
   `--ledger-backup <mappe>`. `--no-newer-ledger` er en uttrykkelig erklæring: slettinger gjort etter sikkerhetskopien kan da ha kommet tilbake og må utføres på nytt.
3. Slettepanelet: be om en ny plan etter oppdateringen før du bekrefter en sletting.

## 3. Ikke verifisert / kjente grenser

- `NOT VERIFIED`: gjenoppretting på NAS-en, kommandoene i `migrate`-containeren, og full katastrofe-restore til produksjon (ikke skriptet, se `docs/remediation/BACKUP_RESTORE_RUNBOOK.md`).
- `migrate` oppdager ikke: gjenoppretting over samme database, fysisk kopi av datamappen, dump tatt før migrasjon 317, eller containere startet på nytt uten `compose up`. `pg_upgrade` gir ny identitet (kjør da
  `reapply-erasures --no-newer-ledger`).
- Den logiske sikkerhetskopien (`BackupService`) har fortsatt ikke episoder, vektorer, profiler eller minnelenker. Den planlagte kopien (`pg_dump`) har alt.
- «Glem» av et faktum som alt er lagt inn i et dagssammendrag, er beste forsøk (vilkårene står i `docs/DATA_ERASURE.md` §3). Arkivsøket kjører i bakgrunnen for hver ytring med innhold: målt lokalt ca. 0,25 s ved 4000
  arkiverte fakta, 400 sammendrag og 200 000 revisjonsrader når mange treffer, ca. 10 ms uten treff, og ca. 0,5 s (inntil 1 s) for en svært lang ytring (rundt 450 ulike ord). Oppslaget i revisjonen har ingen indeks
  på radens id; ingen ny migrasjon nå.
- «Sist brukt» (`last_accessed_at`, `access_count`) er beste forsøk: søket hopper over låste rader, og får det ikke låsen innen 100 ms, hoppes hele oppdateringen over.
- Slettinger gjort etter den nyeste journalen du har, kan ikke gjenanvendes.
- Personomfanget beholder det planen lister under «beholdes». Sletting på tenant-omfang tømmer ikke teksten i jobbradene (oppfølging).
- Bekreftelseskort som opprettes av en tur som allerede pågår mens slettingen utføres, kan bli stående til de utløper. Et forslag (`memory.propose`) senere i en pågående tur etter at slettingen er ferdig, er nye data:
  det lagres i karantene, men det eieren uttrykkelig har bedt om å huske (`owner_stated`, avgjort av betrodd kode) blir aktivt minne med en gang. Nye sensordata (syn, helse, posisjon) som kommer inn etter slettingen,
  er nye data.
- Sirkelens rader hos andre medlemmer (`added_by_person_id`/`invited_by_person_id`) peker fortsatt på sirkelens eier og fjernes først med sirkel-tenanten.

## 4. Rollback

Reverter pakkens commits. Migrasjon 317 er additiv (en kolonne og en tabell): etter en revert blir den stående ubrukt; ingen datakonvertering. En utført sletting kan ikke angres ved rollback; den kan bare hentes tilbake
fra en sikkerhetskopi, og da uten gjenanvendelsen i §1 hvis koden er reversert.
