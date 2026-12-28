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
3. Off-site-retensjon: bruk **én egen off-site-mappe per installasjon** (settene skilles kun på navn/tidsstempel; en delt mappe ville la én installasjon slette en annens sett). Sett kun
   `JARVIS_BACKUP_OFFSITE_RETAIN_DAYS` (standard er `plan`, som aldri sletter) på maskinen som **sender** off-site (NAS-en), og les `offsite-retention plan`.
4. Først når listen stemmer: `JARVIS_BACKUP_OFFSITE_PRUNE=apply`. Sletting er uopprettelig.

| Variabel | Verdier | Standard |
|---|---|---|
| `JARVIS_BACKUP_CATALOG` | nøyaktig `on`; alt annet er av (en ukjent verdi meldes, men stopper aldri backupen) | av |
| `JARVIS_BACKUP_OFFSITE_RETAIN_DAYS` | 1–3650 | av |
| `JARVIS_BACKUP_OFFSITE_KEEP_NEWEST` | 2–1000 | 7 |
| `JARVIS_BACKUP_OFFSITE_PRUNE` | `plan` \| `apply` | `plan` |

## 3. Kommandoer og exit-koder

`catalog rebuild [--accept-lost-catalog]`, `catalog verify`, `catalog show`, `offsite-retention plan`, `offsite-retention apply`, `key-check`.

Exit: `0` i orden · `1` konfig/bruk · `2` kontrollen feilet · `3` opptatt (et annet tikk holder låsen; ingenting gjort) · `4` kan ikke avgjøres (retensjonen er satt på pause, eller nøkkelsjekken er ufullstendig).
`rebuild` og `apply` tar tikk-låsen (`<state>/.backup-schedule.lock`).

## 4. Katalogen

* Én linje per hendelse (`set_created`, `offsite_confirmed`, `restore_verified`, `restore_failed`, `pruned_local`, `pruned_offsite`), modus 0600, kun tilføying; `hash = sha256(prev + kanonisk JSON)`.
  Statusfilen lagrer hodet (`catalog_head`), så en avkortet hale oppdages.
* **LKG** = nyeste sett med bestått restore-verifisering, intakt integritet og faktisk tilgjengelig (lokalt eller off-site). `lkg_offsite` = samme, men off-site-bekreftet.
* Med flagget på skriver backupen også `schema_head` (nyeste migrasjonsnavn) i manifestet, og statuseksporten får seksjonen `catalog {state, restore_points, last_known_good, head_seq}`.
* Er kjeden brutt, halen avkortet eller filen borte mens statusen har et hode, **skrives ingenting** (aldri en ny kjede i stillhet) og tikket logger `catalog_broken`. `rebuild` overskriver aldri en linje.
  Er filen helt borte, krever `rebuild` `--accept-lost-catalog`.
* `verify` hasher hver fil i hvert lokale sett (tar tid). Kjøres `verify`/`show` mens et tikk skriver, kan de melde en forbigående `catalog_tail_incomplete`; kjør på nytt.
* **Ærlig grense:** kjeden er manipulasjons**evidens**, ikke en signatur: den som kan skrive i state-mappen, kan skrive både kjeden og statusen på nytt. Signering og off-site-kopi av katalogen er `DEFERRED`.

## 5. Off-site-retensjon

Rekkefølgen er fast: (1) pauser uten nettverk → (2) listing → kandidater → (3) kun ved `apply`: nyeste fjernsett må være nyeste lokale sett **og** verifiseres mot det → (4) sletting, eldste først, høyst **3 per kjøring**.

* **Aldri slettet:** de N nyeste (`KEEP_NEWEST`), siste off-site-bekreftede sett, siste restore-verifiserte sett, LKG-settene, navn som ikke er ekte daterte settnavn eller ligger i fremtiden, og alt som er yngre enn
  `RETAIN_DAYS` (alderen leses fra navnet, aldri fra fjernlagerets mtime).
* **Pause (ingenting slettes):** `pipeline_stale` (ingen fersk lokal backup), `status_unusable`, `time_gap_hold`, `offsite_failing`, `verify_failing`, `catalog_broken`, `newest_remote_unverifiable`.
  **Feil:** `offsite_retention_list_failed|verify_failed|remove_failed|timeout|config_invalid`. **Ikke støttet:** `offsite_retention_unsupported_adapter`.
* I tikket kjører steget **etter** restore-verifiseringen (så dagens resultat teller). Uten et vellykket off-site-steg i tikket vurderes bare pausene. Oppdages statusfilen nullstilt i samme tikk, slettes
  ingenting før neste. Steget endrer ikke exit-koden (unntak: henger det så vaktbikkja må avbryte tikket, gir det exit 5); resultatet står i statusseksjonen `offsite_retention` (kun når funksjonen er satt opp).
* Med `apply` etterfyller tikket ikke sett som retensjonen ville slettet. `offsite-retention apply` fører `pruned_offsite` i katalogen når katalogen er i bruk.
* **Svakere verifisering:** gir leverandøren ingen SHA-256 (`verification: size_only`, synlig i `status`), er sjekken før sletting en ren størrelsessammenligning, som i dagens off-site-steg. Kontroller da
  av og til med `rclone check --download` (se backup-runbooken §6.3) før du stoler på kopien.

### D-41: hva hver adapter kan

| Operasjon | `local` | `rclone` | `rsync_ssh` | Risiko | Idempotent |
|---|---|---|---|---|---|
| list | ja | ja (`lsjson --dirs-only`) | ja (`--list-only`) | lesing | ja |
| push (kun tilføying, aldri `sync`/`--delete`) | ja | ja (`copy`) | ja | skriving | ja |
| verify | SHA-256 | SHA-256, ellers `size_only` | `--checksum --dry-run` | lesing | ja |
| fetch | ja | ja | ja | lesing | ja (ny mappe) |
| remove (ett sett, kun retensjonen) | ja (kun ekte katalog under markørfilen) | ja (`purge <remote>/<sett>`) | `DEFERRED` (`plan` virker, `apply` gir `unsupported`) | destruktiv, uopprettelig | ja (`removed: false` når borte) |
| listNames (kun `key-check`) | innholdssniff i stedet | `lsjson -R`, kun navn | `--list-only -r`, kun navn | lesing | ja |

Tilgangsstyring og deling i off-site-målet administreres hos leverandøren av eieren og er ikke en del av adapterne. Ingen ny leverandør er valgt (`CORE_DEPENDENCY_DECISION_REQUIRED=false`).
Fjerning i `local` har samme forbehold som annen rekursiv sletting (backup-runbooken §6.9): Node kan ikke lukke kappløpet mot en prosess med skrivetilgang til målet.
Hos en skyleverandør kan `purge` etter leverandørens innstillinger legge filene i papirkurv eller beholde versjoner: plassen er da ikke frigjort og kopien ikke borte. Sjekk dette for den valgte leverandøren (`NOT VERIFIED`).

## 6. Nøkkelhygiene

`key-check` leter etter en age-identitet (privatnøkkel) i backup-, state- og statuseksportmappen og i et lokalt off-site-mål (innholdet i filer ≤ 64 KiB, dybde ≤ 5, ≤ 20 000 oppføringer, symlenker følges ikke), og
sjekker at de nyeste (≤ 3) manifestene er kryptert til den konfigurerte offentlige nøkkelen. Utdata er lukkede ord og tall (`key_colocation`, `detected_in`, `coverage`, `recipient_check`), aldri stier eller innhold.
For `rclone`/`rsync_ssh` ses kun filnavn (`coverage: PARTIAL`). Sjekken leter ikke andre steder på maskinen.

`acceptance-ops.sh nas` har sjekken `O09_key_not_colocated`: `FAIL` ved funnet nøkkel **eller** feil mottaker, `UNKNOWN` når det ikke kan avgjøres, `PASS` bare når begge er i orden.

## 7. Verifisert og ikke verifisert

* **Prøvd lokalt:** hele kjeden mot to Postgres 16-klynger med alle migrasjoner, ekte `pg_dump`/`pg_restore`/`age` og lokalt off-site-mål (`modules/core/test/wpops2b-lifecycle-e2e.test.ts`);
  rclone- og rsync-argv/utdata mot ekte rclone 1.60.1 (lokal backend) og rsync 3.2.8 (lokale stier) (`ops/backup/test/wpops2b-real-tools.test.mjs`, hoppes over uten verktøyene).
* **`NOT VERIFIED`:** NAS-en (inkl. `nas-lifecycle.sh` og `age-docker.sh` for `apply`), rclone mot en skyleverandør, rclones dokumentasjon (ikke lesbar fra byggemiljøet), rsync over ssh, Windows.
* Flytradene `OP-08`/`OP-09` er `planned` (dekket av testene over, ikke av `defineFlow`).

## 8. Tilbakerulling

Fjern variablene fra `.env`: neste tikk oppfører seg som før (ingen katalogskriving, ingen nye eksportseksjoner, ingen sletting). Katalogfilen og valgfrie statusfelt kan bli liggende. Det eneste som ikke
kan rulles tilbake, er off-site-sett som allerede er slettet.

## 9. `DEFERRED`

Restore til produksjon, migrasjonsøvelse og drill-bevis (A3–A5) · kobling til API-et og migrasjonsvakten (del c) · signert katalog og off-site-kopi av den · fjernsletting for `rsync_ssh` · katalog og retensjon
i selvdiagnosen og varsling (API-leseren ignorerer de nye eksportseksjonene til del c; i dag synes de bare i statusfilen, eksporten og kommandoutdata).
