# WP-MC13b: manipulasjonssikker revisjonslogg (hash-kjede, sjekkpunkter, verifisering) - HF3 MC-13 (TA1-TA3)

**Status (2026-12-26): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES OG MED DEN EKTE WORKER-PROSESSEN. IKKE KJØRT MOT NAS-en, INGEN EKTE VARSEL ER SENDT, INGENTING ER `VERIFIED`.**
Branch `claude/wp-mc13b-audit-chain`. Migrasjon **180** (181 er ikke brukt). Jobbene er `DORMANT` bak `JARVIS_MC_AUDIT_CHAIN` (AV som standard). **Selve kjeden bygges alltid av databasen så snart migrasjon 180 er anvendt**; det finnes ikke noe flagg
for det. `CORE_DEPENDENCY_DECISION_REQUIRED=false`. `HARD_EXTERNAL_BLOCKER`: ingen for koden. Ekstern signerer og uforanderlig lagring er en eierbeslutning (leverandør og nøkkel) og er ikke bygget.

## 1. Krav og status

| Krav | Status | Kode | Test |
|---|---|---|---|
| TA1: hash-kjede med sekvens pr. scope | LUKKET HER (rader fra før migrasjonen er ikke beskyttet: PARTIAL) | migrasjon `180_audit_chain.sql`, `modules/core/src/audit-chain/hash.ts` | `wpmc13b-chain` |
| TA2: sjekkpunkter, verifisering, varsel | LUKKET HER uten ekstern signerer og ekstern lagring (PARTIAL: DVALE) | `modules/core/src/audit-chain/`, `apps/api/src/audit-chain-wiring.ts`, `apps/api/src/audit-sink-ack-main.ts` | `wpmc13b-verify`, `wpmc13b-monitor`, `wpmc13b-worker-flow-db`, `wpmc13b-wiring` |
| TA3: domener og oppbevaring | PARTIAL (domener er en kjede pr. tenant og domene; pseudonymisering er åpen) | `jarvis_audit_domain`, erasure-registre, backup | `wpmc13b-chain`, `d395-erasure-coverage`, `wpmc13b-backup-restore` |

## 2. Slik virker kjeden

- Hver ny rad i `audit_events` får en kjederad i `audit_event_chain` (1:1) ved COMMIT (utsatt constraint-trigger) under en advisory-lås pr. tenant. Databasen setter sekvens, forrige hash og hash (SHA-256 over **alle** kolonnene, tidsstempelet med mikrosekunder og æra); ingen innsetter kan velge dem. Feiler kjedeskrivingen, feiler COMMIT.
- En transaksjon som skriver revisjon i flere tenanter tar alle kjedelåsene i fast rekkefølge før den første, så to slike transaksjoner aldri venter på hverandre i motsatt rekkefølge.
- Kjeden ligger i en egen tabell fordi `audit_events` er append-only: kolonner måtte fylles ved INSERT, og låsen måtte da holdes fra innsetting til COMMIT (hele transaksjoner ville serialiseres og kunne vranglåses).
- Scope = (tenant, domene). Domenet utledes av `type`-prefikset (`security`, `platform`, ellers `tenant`; listen står i `jarvis_audit_domain`). Alle revisjonsrader hører til en tenant, så platform- og sikkerhetskjedene er også pr. tenant.
- `audit_chain_genesis` fryser hvor kjeden starter: rader med lavere eller lik `audit_id` er eldre enn kjeden. Genesis lagrer også antall og en digest over de eldre radene, og hvert sjekkpunkt tar med digesten: endres, fjernes eller tilføyes en eldre rad, meldes `legacy_mismatch`. Radene er likevel ikke beskyttet fra før migrasjonen.
- `audit_events`, kjede, sjekkpunkter og genesis avviser UPDATE, DELETE og TRUNCATE også for admin (triggere med `ENABLE ALWAYS`, gjelder også under `session_replication_role = replica`). Runtime-rollen kan bare lese og sette inn kjede og sjekkpunkter, og bare lese genesis.
- Skrivere skal være `READ COMMITTED` (alle revisjonsskrivere er det i dag; de eneste `REPEATABLE READ`-brukerne bare leser). Under en annen isolasjon får COMMIT en serialiseringsfeil (`40001`) når en annen lenke er bekreftet i mellomtiden, og transaksjonen må kjøres på nytt.
- Tenantlisten for rundene hentes fra `tenants`, revisjonsradene og kjede-, sjekkpunkt- og genesisradene (også tenanter uten rad i `tenants` og uten revisjonsrader igjen) med den sidedelte `SECURITY DEFINER`-funksjonen `jarvis_list_audit_tenant_ids`, som bare returnerer `tenant_id` (`jarvis_definer` har kun `SELECT (tenant_id)` på de fire tabellene).
- Migrasjon 180 krever en rolle som ser alle revisjonsrader (superbruker eller `BYPASSRLS`; standard for `migrate`-tjenesten). Ellers stopper den med `audit_chain_genesis_requires_rls_bypass`.
- En ny kolonne på `audit_events` må inn i en ny hash-versjon (en kolonnevakt-test feller en glemt kolonne). En senere migrasjon som setter inn revisjonsrader og etterpå gjør `ALTER TABLE audit_events` i samme fil, feiler («pending trigger events»): sett inn til slutt.

## 3. Det kjeden IKKE beviser

- En databaseadministrator kan slå av triggerne og regne om HELE kjeden, klippe halen eller flytte genesis. Bare eksterne, signerte sjekkpunkter utenfor databasen beviser noe mot det. Sjekkpunkter i databasen avslører en klippet hale bare så lenge de ikke også er fjernet.
- Filsinken ligger på samme vert: den som når filsystemet (samme bruker eller root), kan endre den. Den er ikke uforanderlig (ingen WORM) og ikke på en egen konto.
- **Kort sagt:** den som har BÅDE databaseadmin og skrivetilgang til sinkfilene, kan omskrive historikken i begge uten at noe varsles. Bare ekstern forankring (signerte sjekkpunkter med en nøkkel utenfor verten, eller uforanderlig lagring på en egen konto) hindrer det. Den er ikke bygget (eierspørsmål, §10 (1)).
- Sinken beviser bare noe etter at den er kvittert og så lenge den ligger på varig lagring utenfor databasen: en sink som er tapt eller tømt varsles, men kan ikke rekonstruere det den inneholdt.
- Rader fra før migrasjon 180 er ikke beskyttet.
- Ikke kjedet: `policy_decisions`, `cost_events`, `events`, `approvals`, `security_events`, `platform_secret_audit` og de øvrige journalene (`evolution_change_ledger` har sin egen kjede).
- Korte runder verifiserer bare nye rader. En endret gammel rad oppdages av den fulle runden (senest etter 24 timer, eller ved omstart av worker).

## 4. Flagget og jobbene i worker

| `JARVIS_MC_AUDIT_CHAIN` | Virkning |
|---|---|
| usatt, tom, `off` | Ingen jobb, ingen sjekk, ingen filer (identisk med forrige versjon bortsett fra at databasen bygger kjeden) |
| `observe` | Full verifisering ved oppstart og daglig; sjekkpunkter og verifisering av nye rader hvert 30. minutt; vakthundsjekken `audit_chain`; brudd gir kritisk varsel |
| `enforce` | Som `observe`, krever i tillegg en skrivbar sinkmappe ved oppstart (ellers stopper workeren); feil, advarsler og utdatert verifisering regnes også som kritiske |
| annen verdi | Workeren stopper med `audit_chain_flag_invalid` |

Ingen modus blokkerer handlinger. Andre startkoder: `audit_chain_dir_required` (enforce uten mappe), `audit_chain_dir_invalid` (ikke absolutt sti) og `audit_chain_dir_unwritable:<kode>`.

Ingen egne timere: vakthundens tikk starter en forfallen runde i bakgrunnen og svarer straks med siste status. Sjekken registreres når første fulle runde er ferdig, senest 60 sekunder etter oppstart (da viser den «ikke verifisert ennå» eller «utdatert»). En runde går gjennom tenantlisten sidevis, opptil 100 000 tenanter; flere gir «dekket ikke alle tenanter». Hver spørring i verifiseringen har `lock_timeout` 30 s.

Et funn står til en FULL runde har verifisert den tenanten uten brudd; korte runder og runder som feiler, fjerner det aldri. Etter en runde med feil (også en kort, f.eks. når sinken ikke kan skrives) er neste forfalte runde full, og statusen blir ikke grønn før en full runde har lyktes. Tenant-id-er med uvanlige tegn vises i varsler som en kort hash.

**Ved brudd:** logglinjen `audit_chain_violation` (tenant og koder); en revisjonsrad `security.audit_chain_violation` (DENY) i berørt tenant (kun koder, sekvens og revisjons-ID, aldri innhold); et kritisk varsel gjennom vakthundens nødvarsel (samme melding tidligst hver 6. time);
og en hendelse `watchdog:audit_chain` hvis `JARVIS_INCIDENT_PRODUCERS_ENABLED=true`. Funnet står til en full runde er ren. Den fulle runden lager ikke sjekkpunkt for en tenant med funn; de korte rundene sjekkpunkter fortsatt NYE rader (vern mot at også de klippes).

Statusmeldingene: «revisjonskjeden har avvik (...)» (kritisk), «revisjonsverifiseringen feilet (...)», «... dekket ikke alle tenanter», «... har advarsler (...)», «... er utdatert» (advarsel i `observe`, kritisk i `enforce`), «revisjonskjeden er ikke verifisert ennå» og «revisjonskjeden er verifisert».

## 5. Eiersteg

1. **Utrulling.** `migrate`-tjenesten kjører migrasjon 180. Den tar en kort lås på `audit_events` og leser hele tabellen én gang (genesis). Ta vanlig backup først.
2. **Observer.** Sett `JARVIS_MC_AUDIT_CHAIN=observe` i `.env` og start worker på nytt (`docker compose up -d worker`). Loggen skal vise `"JARVIS_MC_AUDIT_CHAIN":"observe"` i linjen `guard_switch_modes`.
3. **Filsink (valgfritt i observe, påkrevd i enforce).** Containeren har skrivebeskyttet rot, og `/tmp` er `tmpfs` (forsvinner ved omstart: bruk aldri det). Monter en VARIG vertsmappe eid av uid 1000 inn i worker, uten skrivetilgang for gruppe og andre (`chmod 700`; ellers avvises den med `sink_dir_unsafe`), og sett `JARVIS_MC_AUDIT_CHECKPOINT_DIR` til stien inne i containeren, f.eks. i en override-fil (eksempel, NOT VERIFIED):

   ```yaml
   services:
     worker:
       volumes:
         - <vertsmappe>:/var/lib/jarvis/audit-checkpoints
   ```

   Repoets compose har ikke noe slikt volum.
4. **Kvitter sinken.** En ny (eller tapt og gjenopprettet) sink er ikke kvittert: worker skriver ingenting dit og varsler `sink_unacknowledged`. Kjør i den løpende worker-containeren (samme bruker og miljø; NOT VERIFIED i container), først uten `--confirm` (viser tenanter, brudd, sinkadvarsler, feil og hvor mange sjekkpunkter som mangler), deretter med:

   ```sh
   docker compose exec worker node --experimental-transform-types apps/api/src/audit-sink-ack-main.ts
   docker compose exec worker node --experimental-transform-types apps/api/src/audit-sink-ack-main.ts --confirm
   ```

   Kvitteringen verifiserer alle tenanter, skriver en revisjonsrad `security.audit_sink_acknowledgement_started` FØR den tilføyer manglende sjekkpunkter (ved ny kvittering i alle tenanter, ellers der noe skrives eller godtas), skriver markørfilen (`.jarvis-audit-sink.json`) og etterfyller det worker lagret underveis. Raden sier at en kvittering ble startet, ikke at den lyktes: det viser markørfilen (uten den varsler worker `sink_unacknowledged`). Feiler en ny kvittering, er sinken fortsatt ukvittert (var merket skrevet, fjernes det igjen), og kvitteringen kan kjøres på nytt. Unntak: en halv linje fra en avbrutt skriving gir `sink_unreadable` og stopper gjentaket (§6); avbrytes etterfyllingen av en alt kvittert sink, eller drepes prosessen etter at merket er skrevet, gir det som mangler `sink_missing`, og `--accept-violations` kreves. Feiler også fjerningen av merket, står sinken kvittert med mangler, og neste kjøring krever `--accept-violations` etter at det er undersøkt.

   Kvitteringen stopper ved feil, og ved brudd eller sinkadvarsler (`sink_missing`, `sink_unreadable`): disse godtas bare med `--accept-violations` etter at de er undersøkt (godtatte koder per tenant står i revisjonsraden; et ukjent filnavn står ikke i noen rad, så flytt fila til side som bevis). `applied` er `true` bare når noe faktisk ble skrevet eller kvittert. Kode 0 = kjørt, 1 = stoppet, 2 = konfigurasjonsfeil.
5. **Håndhev** (`enforce`) først etter noen døgn uten uforklarte funn.
6. **Tilbake:** sett flagget til `off` (kjeden bygges fortsatt; det er ufarlig). Migrasjonen rulles ikke tilbake. Skulle selve kjedetriggeren hindre skriving (skal ikke skje), er nødtiltaket som admin `ALTER TABLE audit_events DISABLE TRIGGER audit_events_chain_trg;`.
   Rader skrevet mens den er av, meldes varig som `unchained_event`; slå den på igjen med `ENABLE TRIGGER` og dokumenter hvorfor. Isolasjonsbeviset (§7) melder `audit_guard_missing` så lenge en vernetrigger er av; append-only-triggerne må slås på med `ENABLE ALWAYS TRIGGER`.

## 6. Når noe er galt

| Kode | Betyr |
|---|---|
| `sequence_gap` | Et ledd mangler eller er omnummerert |
| `prev_hash_mismatch` | Lenken er brutt (rader byttet eller erstattet) |
| `event_missing` | Revisjonsraden bak et kjedeledd er borte |
| `event_hash_mismatch` | Revisjonsraden er endret etter at den ble kjedet |
| `unchained_event` | En rad nyere enn genesis har ikke noe kjedeledd (satt inn med triggerne av, eller leddet slettet) |
| `genesis_inconsistent` | Startpunktet stemmer ikke med kjeden, sjekkpunktene eller sinken |
| `legacy_mismatch` | En rad eldre enn kjeden er endret, fjernet eller tilføyd siden genesis (antall eller digest avviker) |
| `invalid_audit_id` | En revisjonsrad har en ID som databasens teller ikke kan ha gitt (null eller negativ) |
| `checkpoint_gap`, `checkpoint_mismatch`, `checkpoint_beyond_head` | Sjekkpunktene henger ikke sammen, stemmer ikke med kjeden, eller går lenger enn kjeden (avkortet) |
| `signature_invalid` | Signaturen på et sjekkpunkt stemmer ikke (kun med signerer) |
| `sink_mismatch`, `sink_beyond_head` | Filsinken har en annen rot (historikken skrevet om), eller går lenger enn kjeden (avkortet, eller en eldre kopi gjenopprettet). Behandles som databasebrudd (punkt 3) |

Advarsler:

| Kode | Betyr |
|---|---|
| `sink_unacknowledged` | Sinken er ny eller mistet markørfilen: ingenting skrives dit før eierens kvittering (§5 punkt 4) |
| `sink_missing` | En kvittert sink mangler sjekkpunkter databasen har (avkortet eller slettet, eller en skriving dit feilet eller ble avbrutt) |
| `sink_unreadable` | En linje eller et filnavn kan ikke leses (ugyldig innhold, symlenke, feil filtype eller usikker mappe) |
| `signature_unverifiable` | Signert, men uten signerer, eller signert av en annen enn den konfigurerte |
| `signature_missing` | Med signerer: sjekkpunkter nyere enn det nyeste gyldig signerte er usignerte |

1. **Bevar bevisene:** ta en kopi av databasen og sinkmappen. Ikke «reparer», slett eller rediger noe.
2. Les logglinjene og revisjonsraden. Finn årsaken: planlagt vedlikehold som admin, en restore, eller et angrep. Ved mistanke om angrep: følg break-glass-runbooken (`docs/runbooks/EV0_BREAK_GLASS.md`).
3. **Databasebrudd** er alle bruddkodene over, også `sink_mismatch` og `sink_beyond_head`: sinken er beviset mot databasen, som kan være avkortet eller omskrevet. Det finnes ingen automatisk reparasjon og ingen måte å kvittere et kjent databasebrudd på: det varsles til databasen er gjenopprettet fra en god kopi (åpent eierspørsmål, §10). Bytt ALDRI sinkmappe for å få varselet bort; det gjøres bare når årsaken er kjent og dokumentert (restore av en eldre kopi, §7).
   **Sinksaker** er kun `sink_unacknowledged`, `sink_missing` og en varig `sink_unreadable`. Undersøk dem og ta kopi av mappen før du kvitterer: en tapt, avkortet eller ødelagt fil kan også være spor etter et inngrep, og kvitteringen kan ikke bevise noe om det sinken har mistet.
   - `sink_unacknowledged` og `sink_missing`: kvitteringen (§5 punkt 4). `sink_missing` krever `--accept-violations`.
   - `sink_unreadable` (f.eks. en halv linje): kjør først kvitteringen UTEN `--confirm` mot den gamle mappen. Viser den et brudd (også `sink_mismatch` eller `sink_beyond_head`), er det et databasebrudd. Er det bare sinken, flytt mappen til side som bevis, pek på en ny, tom mappe og kvitter den. Ved usikker mappe eller symlenke: finn ut hvem som endret den, og rett rettighetene.

   Funnet forsvinner først når en full runde har verifisert tenanten rent (ved omstart av worker eller i døgnrunden).
4. **Verifiser på nytt** ved å starte worker (full runde ved oppstart). Status i databasen (som admin):

   ```sql
   SELECT tenant_id, audit_domain, count(*) AS rader, max(chain_seq) AS hode FROM audit_event_chain GROUP BY 1, 2 ORDER BY 1, 2;
   SELECT tenant_id, audit_domain, from_seq, to_seq, created_at, signer_id FROM audit_checkpoints ORDER BY created_at DESC LIMIT 10;
   SELECT * FROM audit_chain_genesis;
   ```

## 7. Backup, gjenoppretting og sink-rotasjon

- Appens backup (Tier 1) tar med kjede, sjekkpunkter og genesis, lest i samme øyeblikksbilde som revisjonsradene. En restore av en kopi UTEN kjedefiler (fra før migrasjon 180) kaller `jarvis_audit_chain_rebaseline()`: radene merkes som eldre enn kjeden, og hver berørt tenant får en kjedet revisjonsrad `security.audit_chain_rebaselined` (`restore_without_chain_files`) - en restore der noen har fjernet kjedefilene skal aldri se ut som urørt historikk. Mangler bare NOEN av de tre kjedefilene, avvises hele restoren (`restore_audit_chain_files_incomplete`).
- Isolasjonsbeviset etter restore (`nas-restore-verify.sh`) kjenner unntaket for de tre tabellene (ingen FK til `tenants`, D-537) kun så lenge runtime-rollen verken kan endre, slette eller tømme dem; mister de vakten, blir beviset rødt. Det melder også `audit_guard_missing` når en av de 12 vernetriggerne mangler eller er slått av, så lenge kjeden finnes eller migrasjon 180 står som anvendt (også når en kjedetabell mangler). Det verifiserer IKKE hash-kjeden (PARTIAL): gjør det med kvitterings-CLI-en uten `--confirm` mot den gjenopprettede databasen (skriver ingenting; NOT VERIFIED på NAS).
- `pg_dump -Fc` / `pg_restore` (ops-backupen) bevarer kjeden: prøvd lokalt mot PostgreSQL 16 (0 funn, triggerne på, ny skriving fortsetter kjeden). Løpet på NAS-en er NOT VERIFIED.
- Gjenoppretter du en kopi som er eldre enn filsinken, melder verifiseringen `sink_beyond_head` og senere `sink_mismatch`. Det er riktig: historikk mangler. Kun da, når restoren er dokumentert (hvilken kopi, når og av hvem) og kvitteringen uten `--confirm` mot den gamle mappen ikke viser andre brudd: flytt den gamle sinkmappen til side som bevis, pek variabelen på en ny, tom mappe og kvitter den (§5 punkt 4). Viser den andre brudd, er det et databasebrudd (§6).

## 8. Oppbevaring og personvern (TA3)

- Kjede, sjekkpunkter og genesis har ingen fritekst (ID-er, sekvenser, hasher). Hashen dekker hele revisjonsraden, også `payload`, som går gjennom hemmelighetsskanningen før lagring.
- Revisjonsrader og kjede slettes ikke ved sletting av en person eller tenant (append-only bevis; ført i sletteplanen og dekningsvakten). `payload` kan inneholde identifikatorer. Å pseudonymisere gamle rader ville bli meldt som manipulasjon: avveiningen sletting mot bevis er en åpen eierbeslutning.
- Ingen oppbevaringsfrist er satt: kjeden får ett ledd pr. revisjonsrad.

## 9. Ytelse (målt 2026-12-26 på en delt maskin med 4 CPU, embedded PostgreSQL 16, `fsync=on`; indikativt)

| Last | Uten kjede | Med kjede |
|---|---|---|
| 1 skriver | 1100-1970 tx/s, p50 0,4-0,6 ms | 760-770 tx/s, p50 1,1-1,2 ms |
| 16 skrivere, én tenant | 4880-4950 tx/s, p50 ca. 3 ms | 1420-1630 tx/s, p50 ca. 10 ms |
| 16 skrivere, 8 tenanter | 5140-7060 tx/s, p50 2-3 ms | 2720-2730 tx/s, p50 5,5 ms |
| 16 skrivere, én tenant, 10 ms arbeid før commit | 810-820 tx/s | 740-790 tx/s, p50 ca. 20 ms |

Bulkskriving i ÉN transaksjon: 10 000 rader ca. 1,0 s, 20 000 rader ca. 1,9 s, 100 000 rader ca. 9 s i commit-fasen (omtrent 90 µs pr. rad). Full verifisering: 30 100 rader på 0,4 s.

Låsen pr. tenant holdes gjennom commit (med disk-synk), så commit for samme tenant går etter hverandre. På tregere disk blir taket lavere (NOT VERIFIED på NAS). En transaksjon med mange revisjonsrader holder låsen mens radene kjedes (andre venter; `lock_timeout` er 30 s, som tilsvarer i størrelsesorden 300 000 rader i én transaksjon). Dagens skrivestier holder seg langt under: følsomhetsoppdateringen av minnet tar høyst 5 000 rader pr. kjøring, avstemmingen av verktøyjournalen skriver i porsjoner og øvrige løkker er små.

**Kjent grense:** én transaksjon som skriver revisjon i svært mange tenanter får omtrent kvadratisk tid i commit-fasen (målt 500 / 1 500 / 8 000 tenanter: 0,5 / 3,9 / 103 s). Ingen kodevei gjør det i dag.

## 10. NOT VERIFIED og åpne spørsmål

**NOT VERIFIED:** kjøring på NAS-en (migrasjon, flagg, volum, kvitterings-CLI i container, varsel til telefon), ytelse på NAS-disk, backup/restore-løpet der, tiden genesis tar på en stor database. Signerer og uforanderlig lagring finnes ikke. `nas-restore-verify.sh` verifiserer ikke hash-kjeden (PARTIAL).

**Eierspørsmål:** (1) ekstern signerer og lagring (`CheckpointSigner`/`CheckpointSink` er klare; ingen leverandør er valgt, og ingen privatnøkkel skal ligge i Jarvis); (2) skal `enforce` begrense handlinger ved brudd (i dag: nei); (3) kvittering av et kjent brudd;
(4) pseudonymisering mot bevis i gamle revisjonsrader; (5) skal brudd også meldes som `audit.checkpoint_failure` i Security Event Plane (MC13a holder i dag worker utenfor, så det krever en endring der).
