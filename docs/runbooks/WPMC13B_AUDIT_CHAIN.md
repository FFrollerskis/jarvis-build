# WP-MC13b: manipulasjonssikker revisjonslogg (hash-kjede, sjekkpunkter, verifisering) - HF3 MC-13 (TA1-TA3)

**Status (2026-12-26): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES OG MED DEN EKTE WORKER-PROSESSEN. IKKE KJØRT MOT NAS-en, INGEN EKTE VARSEL ER SENDT, INGENTING ER `VERIFIED`.**
Branch `claude/wp-mc13b-audit-chain`. Migrasjon **180** (181 er ikke brukt). Jobbene er `DORMANT` bak `JARVIS_MC_AUDIT_CHAIN` (AV som standard). **Selve kjeden bygges alltid av databasen så snart migrasjon 180 er anvendt**; det finnes ikke noe flagg
for det. `CORE_DEPENDENCY_DECISION_REQUIRED=false`. `HARD_EXTERNAL_BLOCKER`: ingen for koden. Ekstern signerer og uforanderlig lagring er en eierbeslutning (leverandør og nøkkel) og er ikke bygget.

## 1. Krav og status

| Krav | Status | Kode | Test |
|---|---|---|---|
| TA1: hash-kjede med sekvens pr. scope | LUKKET HER (rader fra før migrasjonen er ikke beskyttet: PARTIAL) | migrasjon `180_audit_chain.sql`, `modules/core/src/audit-chain/hash.ts` | `wpmc13b-chain` |
| TA2: sjekkpunkter, verifisering, varsel | LUKKET HER uten ekstern signerer og ekstern lagring (PARTIAL: DVALE) | `modules/core/src/audit-chain/`, `apps/api/src/audit-chain-wiring.ts` | `wpmc13b-verify`, `wpmc13b-monitor`, `wpmc13b-worker-flow-db` |
| TA3: domener og oppbevaring | PARTIAL (domener er en kjede pr. tenant og domene; pseudonymisering er åpen) | `jarvis_audit_domain`, erasure-registre, backup | `wpmc13b-chain`, `d395-erasure-coverage`, `wpmc13b-backup-restore` |

## 2. Slik virker kjeden

- Hver ny rad i `audit_events` får en kjederad i `audit_event_chain` (1:1) ved COMMIT (utsatt constraint-trigger) under en advisory-lås pr. tenant. Databasen setter sekvens, forrige hash og hash (SHA-256 over **alle** kolonnene); ingen innsetter kan velge dem. Feiler kjedeskrivingen, feiler COMMIT.
- Kjeden ligger i en egen tabell fordi `audit_events` er append-only: kolonner måtte fylles ved INSERT, og låsen måtte da holdes fra innsetting til COMMIT (hele transaksjoner ville serialiseres og kunne vranglåses).
- Scope = (tenant, domene). Domenet utledes av `type`-prefikset (`security`, `platform`, ellers `tenant`; listen står i `jarvis_audit_domain`). Alle revisjonsrader hører til en tenant, så platform- og sikkerhetskjedene er også pr. tenant.
- `audit_chain_genesis` fryser hvor kjeden starter: rader med lavere eller lik `audit_id` er eldre enn kjeden.
- `audit_events`, kjede, sjekkpunkter og genesis avviser UPDATE, DELETE og TRUNCATE også for admin (triggere med `ENABLE ALWAYS`, gjelder også under `session_replication_role = replica`). Runtime-rollen kan bare lese og sette inn kjede og sjekkpunkter, og bare lese genesis.
- Skrivere skal være `READ COMMITTED` (alle er det i dag). En annen isolasjon gir brudd på unik-regelen og en COMMIT som feiler.
- Migrasjon 180 krever en rolle som ser alle revisjonsrader (superbruker eller `BYPASSRLS`; standard for `migrate`-tjenesten). Ellers stopper den med `audit_chain_genesis_requires_rls_bypass`.
- En ny kolonne på `audit_events` må inn i en ny hash-versjon (en kolonnevakt-test feller en glemt kolonne). En senere migrasjon som setter inn revisjonsrader og etterpå gjør `ALTER TABLE audit_events` i samme fil, feiler («pending trigger events»): sett inn til slutt.

## 3. Det kjeden IKKE beviser

- En databaseadministrator kan slå av triggerne og regne om HELE kjeden, klippe halen eller flytte genesis. Bare eksterne, signerte sjekkpunkter utenfor databasen beviser noe mot det. Sjekkpunkter i databasen avslører en klippet hale bare så lenge de ikke også er fjernet.
- Filsinken ligger på samme vert: den som når filsystemet (samme bruker eller root), kan endre den. Den er ikke uforanderlig (ingen WORM) og ikke på en egen konto.
- Rader fra før migrasjon 180 er ikke beskyttet.
- Ikke kjedet: `policy_decisions`, `cost_events`, `events`, `approvals`, `security_events`, `platform_secret_audit` og de øvrige journalene (`evolution_change_ledger` har sin egen kjede).
- En tenant uten rad i `tenants` verifiseres bare hvis sinken kjenner den.
- Korte runder verifiserer bare nye rader. En endret gammel rad oppdages av den fulle runden (senest etter 24 timer, eller ved omstart av worker).

## 4. Flagget og jobbene i worker

| `JARVIS_MC_AUDIT_CHAIN` | Virkning |
|---|---|
| usatt, tom, `off` | Ingen jobb, ingen sjekk, ingen filer (identisk med forrige versjon bortsett fra at databasen bygger kjeden) |
| `observe` | Full verifisering ved oppstart og daglig; sjekkpunkter og verifisering av nye rader hvert 30. minutt; vakthundsjekken `audit_chain`; brudd gir kritisk varsel |
| `enforce` | Som `observe`, krever i tillegg en skrivbar sinkmappe ved oppstart (ellers stopper workeren); feil, advarsler og utdatert verifisering regnes også som kritiske |
| annen verdi | Workeren stopper med `audit_chain_flag_invalid` |

Ingen modus blokkerer handlinger. Andre startkoder: `audit_chain_dir_required` (enforce uten mappe), `audit_chain_dir_invalid` (ikke absolutt sti) og `audit_chain_dir_unwritable:<kode>`.

Ingen egne timere: vakthundens tikk starter en forfallen runde i bakgrunnen og svarer straks med siste status. Sjekken registreres først når første fulle runde er ferdig.

**Ved brudd:** logglinjen `audit_chain_violation` (tenant og koder); en revisjonsrad `security.audit_chain_violation` (DENY) i berørt tenant (kun koder, sekvens og revisjons-ID, aldri innhold); et kritisk varsel gjennom vakthundens nødvarsel (samme melding tidligst hver 6. time);
og en hendelse `watchdog:audit_chain` hvis `JARVIS_INCIDENT_PRODUCERS_ENABLED=true`. Funnet står til en full runde er ren. Den fulle runden lager ikke sjekkpunkt for en tenant med funn; de korte rundene sjekkpunkter fortsatt NYE rader (vern mot at også de klippes).

Statusmeldingene: «revisjonskjeden har avvik (...)» (kritisk), «revisjonsverifiseringen feilet (...)», «... har advarsler (...)», «... er utdatert» (advarsel i `observe`, kritisk i `enforce`), «revisjonskjeden er ikke verifisert ennå» og «revisjonskjeden er verifisert».

## 5. Eiersteg

1. **Utrulling.** `migrate`-tjenesten kjører migrasjon 180. Den tar en kort lås på `audit_events` og leser hele tabellen én gang (genesis). Ta vanlig backup først.
2. **Observer.** Sett `JARVIS_MC_AUDIT_CHAIN=observe` i `.env` og start worker på nytt (`docker compose up -d worker`). Loggen skal vise `"JARVIS_MC_AUDIT_CHAIN":"observe"` i linjen `guard_switch_modes`.
3. **Filsink (valgfritt i observe, påkrevd i enforce).** Containeren har skrivebeskyttet rot. Monter en vertsmappe eid av uid 1000 inn i worker og sett `JARVIS_MC_AUDIT_CHECKPOINT_DIR` til stien inne i containeren, f.eks. i en override-fil (eksempel, NOT VERIFIED):

   ```yaml
   services:
     worker:
       volumes:
         - <vertsmappe>:/var/lib/jarvis/audit-checkpoints
   ```

   Repoets compose har ikke noe slikt volum.
4. **Håndhev** (`enforce`) først etter noen døgn uten uforklarte funn.
5. **Tilbake:** sett flagget til `off` (kjeden bygges fortsatt; det er ufarlig). Migrasjonen rulles ikke tilbake. Skulle selve kjedetriggeren hindre skriving (skal ikke skje), er nødtiltaket som admin `ALTER TABLE audit_events DISABLE TRIGGER audit_events_chain_trg;`.
   Rader skrevet mens den er av, meldes varig som `unchained_event`; slå den på igjen med `ENABLE TRIGGER` og dokumenter hvorfor.

## 6. Når noe er galt

| Kode | Betyr |
|---|---|
| `sequence_gap` | Et ledd mangler eller er omnummerert |
| `prev_hash_mismatch` | Lenken er brutt (rader byttet eller erstattet) |
| `event_missing` | Revisjonsraden bak et kjedeledd er borte |
| `event_hash_mismatch` | Revisjonsraden er endret etter at den ble kjedet |
| `unchained_event` | En rad nyere enn genesis har ikke noe kjedeledd (satt inn med triggerne av, eller leddet slettet) |
| `genesis_inconsistent` | Startpunktet stemmer ikke med kjeden, sjekkpunktene eller sinken |
| `checkpoint_gap`, `checkpoint_mismatch`, `checkpoint_beyond_head` | Sjekkpunktene henger ikke sammen, stemmer ikke med kjeden, eller går lenger enn kjeden (avkortet) |
| `signature_invalid` | Signaturen på et sjekkpunkt stemmer ikke (kun med signerer) |
| `sink_mismatch`, `sink_beyond_head` | Filsinken har en annen rot (historikken skrevet om), eller går lenger enn kjeden (avkortet, eller en eldre kopi gjenopprettet) |

Advarsler: `sink_missing` (sinken mangler eldre poster), `sink_unreadable` (en linje kan ikke leses), `signature_unverifiable` (signert, men ingen signerer satt).

1. **Bevar bevisene:** ta en kopi av databasen og sinkmappen. Ikke «reparer», slett eller rediger noe.
2. Les logglinjene og revisjonsraden. Finn årsaken: planlagt vedlikehold som admin, en restore, eller et angrep. Ved mistanke om angrep: følg break-glass-runbooken (`docs/runbooks/EV0_BREAK_GLASS.md`).
3. Det finnes ingen automatisk reparasjon og ingen måte å kvittere et kjent brudd på: det varsles til databasen er gjenopprettet fra en god kopi (åpent eierspørsmål, §10).
4. **Verifiser på nytt** ved å starte worker (full runde ved oppstart). Status i databasen (som admin):

   ```sql
   SELECT tenant_id, audit_domain, count(*) AS rader, max(chain_seq) AS hode FROM audit_event_chain GROUP BY 1, 2 ORDER BY 1, 2;
   SELECT tenant_id, audit_domain, from_seq, to_seq, created_at, signer_id FROM audit_checkpoints ORDER BY created_at DESC LIMIT 10;
   SELECT * FROM audit_chain_genesis;
   ```

## 7. Backup, gjenoppretting og sink-rotasjon

- Appens backup (Tier 1) tar med kjede, sjekkpunkter og genesis, lest i samme øyeblikksbilde som revisjonsradene. En restore av en kopi fra før migrasjon 180 kaller `jarvis_audit_chain_rebaseline()`: radene merkes som eldre enn kjeden.
- Isolasjonsbeviset etter restore (`nas-restore-verify.sh`) kjenner unntaket for de tre tabellene (ingen FK til `tenants`, D-537) kun så lenge runtime-rollen verken kan endre, slette eller tømme dem; mister de vakten, blir beviset rødt.
- `pg_dump -Fc` / `pg_restore` (ops-backupen) bevarer kjeden: prøvd lokalt mot PostgreSQL 16 (0 funn, triggerne på, ny skriving fortsetter kjeden). Løpet på NAS-en er NOT VERIFIED.
- Gjenoppretter du en kopi som er eldre enn filsinken, melder verifiseringen `sink_beyond_head` og senere `sink_mismatch`. Det er riktig: historikk mangler. Flytt den gamle sinkmappen til side som bevis og pek variabelen på en ny, tom mappe.

## 8. Oppbevaring og personvern (TA3)

- Kjede, sjekkpunkter og genesis har ingen fritekst (ID-er, sekvenser, hasher). Hashen dekker hele revisjonsraden, også `payload`, som går gjennom hemmelighetsskanningen før lagring.
- Revisjonsrader og kjede slettes ikke ved sletting av en person eller tenant (append-only bevis; ført i sletteplanen og dekningsvakten). `payload` kan inneholde identifikatorer. Å pseudonymisere gamle rader ville bli meldt som manipulasjon: avveiningen sletting mot bevis er en åpen eierbeslutning.
- Ingen oppbevaringsfrist er satt: kjeden får ett ledd pr. revisjonsrad.

## 9. Ytelse (målt 2026-12-26 på en delt maskin med 4 CPU, embedded PostgreSQL 16, `fsync=on`; indikativt)

| Last | Uten kjede | Med kjede |
|---|---|---|
| 1 skriver | 825-1236 tx/s, p50 0,6-0,9 ms | 473-571 tx/s, p50 1,5-1,8 ms |
| 16 skrivere, én tenant | 3000-4500 tx/s, p50 3-4 ms | 690-770 tx/s, p50 19-22 ms |
| 16 skrivere, 8 tenanter | 3600-4400 tx/s | ca. 1950 tx/s, p50 7,6 ms |
| 16 skrivere, én tenant, 10 ms arbeid før commit | ca. 1250 tx/s | 690-760 tx/s |
| Full verifisering | - | ca. 50 000 rader/s |

Låsen pr. tenant holdes gjennom commit (med disk-synk), så commit for samme tenant går etter hverandre. På tregere disk blir taket lavere (NOT VERIFIED på NAS). En transaksjon med svært mange revisjonsrader holder låsen mens radene kjedes (andre venter; `lock_timeout` er 30 s).

## 10. NOT VERIFIED og åpne spørsmål

**NOT VERIFIED:** kjøring på NAS-en (migrasjon, flagg, volum, varsel til telefon), ytelse på NAS-disk, backup/restore-løpet der, tiden genesis tar på en stor database. Signerer og uforanderlig lagring finnes ikke.

**Eierspørsmål:** (1) ekstern signerer og lagring (`CheckpointSigner`/`CheckpointSink` er klare; ingen leverandør er valgt, og ingen privatnøkkel skal ligge i Jarvis); (2) skal `enforce` begrense handlinger ved brudd (i dag: nei); (3) kvittering av et kjent brudd;
(4) pseudonymisering mot bevis i gamle revisjonsrader; (5) skal brudd også meldes som `audit.checkpoint_failure` i Security Event Plane (MC13a holder i dag worker utenfor, så det krever en endring der).
