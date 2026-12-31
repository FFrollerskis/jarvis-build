# Backup-livssyklus: katalog, off-site-retensjon og nøkkelhygiene (WP-OPS2b)

**Status:** `DORMANT` (alle flagg er av; usatt = dagens oppførsel). Bygget og testet lokalt. `NOT VERIFIED` på NAS. Denne runbooken dekker del a1 (A0, A1, A2, A6). Restore til produksjon,
migrasjonsøvelse og restore-øvelse med bevisfil (A3–A5) og kobling i API-et (del c) er **ikke** med her. Grunnlaget (backup, off-site-kopi, restore-verifisering, akseptanse) står i
[BACKUP_RESTORE_RUNBOOK](../remediation/BACKUP_RESTORE_RUNBOOK.md).

Alt her kjøres **kun av eieren på verten** (cron-tikket eller en kommando). Ingen Jarvis-komponent (verktøy, rute, jobb) kaller det.

## 1. Hva som finnes

| Del | Hva | Slås på med |
|---|---|---|
| Katalog | `<state>/backup-catalog.jsonl`: hash-kjede over hva som har skjedd med hvert sett; restore-punkter og siste kjente gode sett (LKG) | `JARVIS_BACKUP_CATALOG=on` |
| Off-site-retensjon | Sletter gamle sett i off-site-målet (`plan` viser, `apply` sletter) | `JARVIS_BACKUP_OFFSITE_RETAIN_DAYS` (+ `JARVIS_BACKUP_OFFSITE_PRUNE=apply`) |
| Nøkkelhygiene | Ligger privatnøkkelen sammen med backupene? Er settene kryptert til riktig mottaker? Kun lesing | egen kommando (`key-check`), sjekk `O09_key_not_colocated` |

Kommandoinngang: `node ops/backup/lifecycle.mjs <kommando> --out <backup-mappe> [--state-dir <mappe>] [--json]`. På NAS-en: `bash ops/backup/nas-lifecycle.sh <backup-mappe> <kommando>` (leser kun
`JARVIS_BACKUP_*` fra `.env`; `NOT VERIFIED` på NAS).

## 2. Aktivering trinn for trinn

1. Kjør `key-check` (leser kun). Forventet exit 0.
2. Sett `JARVIS_BACKUP_CATALOG=on` i `.env`. Neste tikk bruker det (ingen omstart). Kjør deretter `catalog rebuild` og `catalog verify` (begge exit 0). Kjør `catalog rebuild` også **hver gang flagget slås på
   igjen** etter å ha vært av, eller etter at sett er slettet for hånd: det fører forsvunne sett som `observed_missing`.
3. Off-site-retensjon: bruk **én egen off-site-mappe per installasjon** (settene skilles kun på navn/tidsstempel; en delt mappe ville la én installasjon slette en annens sett, og det hindres ikke teknisk). Sett kun
   `JARVIS_BACKUP_OFFSITE_RETAIN_DAYS` (standard er `plan`, som aldri sletter) på maskinen som **sender** off-site (NAS-en), og les `offsite-retention plan` (hele listen).
4. Først når listen stemmer: `JARVIS_BACKUP_OFFSITE_PRUNE=apply`. Sletting er uopprettelig.

| Variabel | Verdier | Standard |
|---|---|---|
| `JARVIS_BACKUP_CATALOG` | nøyaktig `on`; alt annet er av (en ukjent verdi meldes, men stopper aldri backupen) | av |
| `JARVIS_BACKUP_OFFSITE_RETAIN_DAYS` | 1–3650 | av |
| `JARVIS_BACKUP_OFFSITE_KEEP_NEWEST` | 2–1000 | 7 |
| `JARVIS_BACKUP_OFFSITE_PRUNE` | `plan` \| `apply` | `plan` |

## 3. Kommandoer og exit-koder

`catalog rebuild [--accept-lost-catalog]`, `catalog repair`, `catalog verify`, `catalog show`, `offsite-retention plan`, `offsite-retention apply`, `key-check`.

Exit: `0` i orden · `1` konfig/bruk · `2` kontrollen feilet · `3` opptatt (et annet tikk holder låsen; ingenting gjort) · `4` kan ikke avgjøres (retensjonen er satt på pause, eller nøkkelsjekken er ufullstendig).
`rebuild`, `repair` og `apply` tar tikk-låsen (`<state>/.backup-schedule.lock`).

## 4. Katalogen

* Én linje per hendelse (`set_created`, `offsite_confirmed`, `restore_verified`, `restore_failed`, `pruned_local`, `pruned_offsite`), modus 0600, kun tilføying; `hash = sha256(prev + kanonisk JSON)`.
  Statusfilen lagrer hodet (`catalog_head`), så en avkortet hale oppdages.
* **LKG** = nyeste sett med bestått restore-verifisering, intakt integritet og faktisk tilgjengelig (se under). `lkg_offsite` = samme, men off-site-bekreftet.
* **Tilgjengelig** betyr SETT: lokalt på disken nå, eller i off-site-målet sist det ble listet (`catalog show`: `offsite_state` = `seen` / `not_found` / `unknown`). Tikket og `offsite-retention apply`
  oppdaterer `<state>/offsite-inventory.json`; listingen gjelder bare samme mål og utløper etter 3 × backup-intervallet. `catalog verify` og `show` lister målet direkte (kun lesing). Et sett katalogen bare
  *har ført* som sendt, vises ikke som tilgjengelig. **Grense (`DEFERRED`):** «sett» er bare mappenavnet i målet, og bekreftelsen er ikke bundet til målet. Et sett som siden er
  delvis slettet eller delvis sendt på nytt (også til et annet mål) kan derfor vises som tilgjengelig og `lkg_offsite`. Det gjelder også vernet mot sletting: sletting fjerner bare sett som har minst
  `KEEP_NEWEST` komplette (SHA-256 kontrollert i samme kjøring) nyere sett, men det sist verifiserte settet vernes på **navnet**. Er kopien av det skadet, blir den likevel stående, mens eldre,
  verifiserte sett kan slettes. Lokal retensjon verner det samme settet; er den lokale kopien også borte, kan du ende uten noen komplett kopi som har bestått restore-verifisering.
* **Dom eller bare feil:** `restore_failed` (og dom-koden `verify_integrity` / `verify_mismatch` i kvitteringen) skrives kun når verifiseringen FANT et avvik i settet: en fil som finnes men
  avviker fra sjekksummen, ugyldig manifest eller globals, tabell-/radavvik eller et isolasjonsbrudd. Et isolasjonsbrudd har ingen egen feilkode: kvitteringen beholder `error_code: verify_failed`
  og bærer dommen i feltet `verdict` (en eldre NAS-versjon ser bort fra feltet). Alt annet (verktøykrasj, Docker nede, nettfeil ved henting, off-site ikke à jour, filer
  som mangler i en hentet kopi, feil privatnøkkel, full scratch-disk eller annet i selve restore-steget) er ingen dom: status og heartbeat melder feilen og off-site-retensjonen pauser, men
  siste kjente gode står. Et sett som virkelig ikke lar seg gjenopprette i restore-steget står derfor som uverifisert (aldri LKG). Et feilet sett er aldri LKG; en dom fra PC-en føres av tikket,
  `offsite-retention apply` eller `catalog rebuild`.
* **Kvittering fra før oppgraderingen:** `verify_failed` føres aldri. `verify_integrity` / `verify_mismatch` føres som før; hadde den gamle verifisereren hentet en ufullstendig off-site-kopi og
  meldt den som integritetsfeil, kan det gi én feillinje (den kan ikke skilles fra en ekte dom).
* Med flagget på skriver backupen også `schema_head` (nyeste migrasjonsnavn) i manifestet (en manuell `nas-backup.sh` gjør ikke det), og statuseksporten får seksjonen `catalog {state, restore_points, last_known_good, head_seq}`.
* **Brudd** (kjeden brutt, halen avkortet, eller filen borte mens statusen har et hode): **ingenting skrives** (aldri en ny kjede i stillhet), tikket logger `catalog_broken`, eksporten sier `state: "broken"` med
  `problem`, `schedule.mjs status` viser `catalog` og gir exit 1 (etter de andre feilene), og off-site-retensjonen pauser. `rebuild` overskriver aldri en linje.
* **Reparasjon:** `catalog repair` retter KUN en halvskrevet siste linje (krasj midt i en skriving): originalen beholdes som `backup-catalog.jsonl.damaged-…`, og de fullstendige linjene står uendret. Alt annet
  nektes; da er veien `catalog rebuild --accept-lost-catalog`, som **arkiverer** filen (`….archived-…`, beholdes) og bygger en ny fra disken og statusen. Historikken før ligger da bare i arkivfilen.
* **Tak:** 32 MiB. Fra 75 % viser `status`-kommandoen og eksporten `warning: "near_limit"`, og tikket logger `catalog_capacity` (ett warn per tikk). Når en linje så stor som den lengste ikke
  får plass (eller en skriving er avvist) heter det `full` i status, eksport og logg; ingenting mer føres (et avvist skriveforsøk logges `catalog_full`), og katalogen står lesbar og gyldig.
  Utvei: `catalog rebuild --accept-lost-catalog` (arkiverer en nesten full katalog og bygger en ny).
* `verify` hasher hver fil i hvert lokale sett (tar tid). Kjøres `verify`/`show` mens et tikk skriver, kan de melde en forbigående `catalog_tail_incomplete`; kjør på nytt.
* **Ærlig grense:** kjeden er manipulasjons**evidens**, ikke en signatur: den som kan skrive i state-mappen, kan skrive både kjeden og statusen på nytt. Signering og off-site-kopi av katalogen er `DEFERRED`.

## 5. Off-site-retensjon

Rekkefølgen er fast (også i `plan`, som aldri sletter): (1) pauser uten nettverk → (2) listing → kandidater etter navn → (3) det nyeste fjernsettet må være det nyeste lokale og verifisere mot det →
(4) de `KEEP_NEWEST` nyeste **bekreftede** settene bestemmer grensen → (5) kun `apply`: sletting, eldste først, høyst **3 per kjøring**.

* **Bekreftet** = SHA-256 kontrollert i samme kjøring mot det lokale manifestet; for et sett uten lokal kopi mot filsummene katalogen fikk da det ble sendt (krever katalogen på). `size_only` og `rsync`-sjekken
  bekrefter aldri, og et delvis opplastet sett teller aldri. **Et sett slettes bare når minst `KEEP_NEWEST` bekreftede sett er NYERE enn det**; ellers `too_few_confirmed_sets` og ingenting slettes.
  Følger: rclone mot en leverandør uten SHA-256 sletter aldri; er `KEEP_NEWEST` større enn antallet lokale sett, trengs katalogen.
* **Aldri slettet:** de N nyeste bekreftede og alt nyere enn det eldste av dem, siste off-site-bekreftede sett, siste restore-verifiserte sett, LKG-settene (og nyeste gode som faktisk finnes i målet; vernet følger navnet, se §4), navn
  som ikke er ekte daterte settnavn eller ligger i fremtiden, og alt som er yngre enn `RETAIN_DAYS` (alderen leses fra navnet, aldri fra fjernlagerets mtime).
* **Ufullstendige sett:** med retensjon på sender tikket lokale sett som finnes i målet men ikke består `verify` (avbrutt opplasting) på nytt, til `KEEP_NEWEST` er komplette. `local` overskriver aldri et
  skadet sett (det logges som `offsite_backfill_failed`; fjern det for hånd).
* **Pause (ingenting slettes):** `pipeline_stale` (ingen fersk lokal backup), `status_unusable`, `time_gap_hold`, `offsite_failing`, `verify_failing`, `catalog_broken`, `newest_remote_unverifiable`,
  `too_few_confirmed_sets`. **Feil:** `offsite_retention_list_failed|verify_failed|remove_failed|timeout|config_invalid`. **Ikke støttet:** `offsite_retention_unsupported_adapter`.
* `apply`-kommandoen krever `JARVIS_BACKUP_OFFSITE_PRUNE=apply` i miljøet (ellers `prune_mode_plan`): ellers ville neste tikk etterfylt det som nettopp ble slettet. Med `apply` etterfyller tikket heller
  ikke sett som retensjonen ville slettet. Kommandoen fører `pruned_offsite` i katalogen når katalogen er i bruk.
* `plan` viser hele listen. Fordi den også verifiserer, trenger den `age` (`nas-lifecycle.sh` starter `age`-containeren for både `plan` og `apply`).
* I tikket kjører steget **etter** restore-verifiseringen (så dagens resultat teller). Uten et vellykket off-site-steg i tikket vurderes bare pausene. Oppdages statusfilen nullstilt i samme tikk, slettes
  ingenting før neste. Steget endrer ikke exit-koden (unntak: henger det så vaktbikkja må avbryte tikket, gir det exit 5); resultatet står i statusseksjonen `offsite_retention` (kun når funksjonen er satt opp).
* Med retensjon er tikk-taket 735 min med standardfristene; `infra/backup/jarvis-backup.service` har `TimeoutStartSec=14h` (økes en frist, må den økes).
* **Lokalt off-site-mål** nektes når det (også via symlenke) ligger inne i backup- eller state-mappen.

### D-41: hva hver adapter kan

| Operasjon | `local` | `rclone` | `rsync_ssh` | Risiko | Idempotent |
|---|---|---|---|---|---|
| list | ja | ja (`lsjson --dirs-only`) | ja (`--list-only`) | lesing | ja |
| push (kun tilføying, aldri `sync`/`--delete`) | ja | ja (`copy`) | ja | skriving | ja |
| verify | SHA-256 | SHA-256, ellers `size_only` | `--checksum --dry-run` (bekrefter ikke SHA-256) | lesing | ja |
| fetch | ja | ja | ja | lesing | ja (ny mappe) |
| remove (ett sett, kun retensjonen) | ja (kun ekte katalog under markørfilen) | ja (`purge <remote>/<sett>`) | `DEFERRED` (`plan` virker, `apply` gir `unsupported`) | destruktiv, uopprettelig | ja (`removed: false` når borte) |
| listNames (kun `key-check`) | innholdssniff i stedet | `lsjson -R`, kun navn | `--list-only -r`, kun navn | lesing | ja |

Tilgangsstyring og deling i off-site-målet administreres hos leverandøren av eieren og er ikke en del av adapterne. Ingen ny leverandør er valgt (`CORE_DEPENDENCY_DECISION_REQUIRED=false`).
Fjerning i `local` har samme forbehold som annen rekursiv sletting (backup-runbooken §6.9): Node kan ikke lukke kappløpet mot en prosess med skrivetilgang til målet.
Hos en skyleverandør kan `purge` etter leverandørens innstillinger legge filene i papirkurv eller beholde versjoner: plassen er da ikke frigjort og kopien ikke borte. Sjekk dette for den valgte leverandøren (`NOT VERIFIED`).
`rclone lsjson` leses til høyst 5000 oppføringer: en rekursiv navnelisting (`key-check`) på grensen er `unknown`.

## 6. Nøkkelhygiene

`key-check` leter etter en age-identitet (privatnøkkel) i backup-, state- og statuseksportmappen og i et lokalt off-site-mål, og sjekker at de nyeste (≤ 3) manifestene er kryptert til den konfigurerte
offentlige nøkkelen. Innholdet leses (også UTF-16; filer over 64 KiB strømmes gjennom, høyst 64 MiB per fil og 512 MiB per sted; store age-filer er chiffertekst og leses ikke), dybde ≤ 5, ≤ 20 000
oppføringer, symlenker følges ikke. Kan noe ikke vurderes (ulesbart, for stort, et nøkkelaktig filnavn uten synlig nøkkel, lokalt mål uten markørfilen = umontert), er svaret `unknown`, aldri `none`.
Utdata er lukkede ord og tall (`key_colocation`, `detected_in`, `coverage`, `recipient_check`), aldri stier eller innhold. For `rclone`/`rsync_ssh` ses kun filnavn (`coverage: PARTIAL`). Sjekken leter ikke
andre steder på maskinen.

`acceptance-ops.sh nas` har sjekken `O09_key_not_colocated` (kjører uansett flagg): `FAIL` ved funnet nøkkel **eller** feil mottaker, `PASS` bare når ingen nøkkel er funnet **og** mottakersjekken er
`match`, ellers `UNKNOWN`.

## 7. Verifisert og ikke verifisert

* **Prøvd lokalt:** hele kjeden mot to Postgres 16-klynger med alle migrasjoner, ekte `pg_dump`/`pg_restore`/`age` og lokalt off-site-mål (`modules/core/test/wpops2b-lifecycle-e2e.test.ts`);
  rclone- og rsync-argv/utdata mot ekte rclone 1.60.1 (lokal backend) og rsync 3.2.8 (lokale stier) (`ops/backup/test/wpops2b-real-tools.test.mjs`, hoppes over uten verktøyene).
* **`NOT VERIFIED`:** NAS-en (inkl. `nas-lifecycle.sh`, `age-docker.sh` og systemd-fristen), rclone mot en skyleverandør, rclones dokumentasjon (ikke lesbar fra byggemiljøet), rsync over ssh, Windows.
* Flytradene `OP-08`/`OP-09` er `planned` (dekket av testene over, ikke av `defineFlow`).

## 8. Tilbakerulling

Fjern variablene fra `.env`: neste tikk oppfører seg som før (ingen katalogskriving, ingen nye eksportseksjoner, ingen sletting). Katalogfilen, `offsite-inventory.json` og valgfrie statusfelt kan bli
liggende. Akseptansesjekken `O09` er ikke flaggstyrt. Det eneste som ikke kan rulles tilbake, er off-site-sett som allerede er slettet.

## 9. `DEFERRED`

Restore til produksjon, migrasjonsøvelse og drill-bevis (A3–A5) · kobling til API-et og migrasjonsvakten (del c) · signert katalog og off-site-kopi av den · fjernsletting for `rsync_ssh` · katalog og
retensjon i selvdiagnosen og varsling (API-leseren ignorerer de nye eksportseksjonene til del c; i dag synes de bare i statusfilen, eksporten og kommandoutdata) · binde off-site-bekreftelsen til
målet og kontrollere innholdet før et punkt vises som `lkg_offsite` (§4).

D-41-hull (eierstyring som ikke finnes ennå): slette ett valgt off-site-sett etter navn · merke et sett «behold alltid» · avstemme katalogen mot en off-site-liste (føre sett som er forsvunnet fra målet).
