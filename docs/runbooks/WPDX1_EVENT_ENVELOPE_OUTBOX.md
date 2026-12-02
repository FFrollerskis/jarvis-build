# WP-DX1a: korrelasjonskontrakt, EventEnvelope v2, hendelsestype-register og Postgres-utboks

**Status: DORMANT / BUILT_UNWIRED og `NOT VERIFIED`.** Alt er bygd og testet med enhetstester og mot ekte embedded Postgres 16 (runtime-rollen, RLS gjelder), men ingenting er koblet: ingen fil under `apps/*` importerer koden, det finnes ingen flagg
(`JARVIS_CORRELATION_V2` kommer i DX1b), og ingen produsent skriver v2-hendelser. `EventWriter.append` (v1) er uendret og skriver samme rad og samme revisjon som før (bevist i `modules/core/test/dx1-v1-parity.test.ts`). Ingenting er
observert på NAS eller live; ingen port eller nivå står som PASS. Dette er **del a** (HF6 DX1, kontraktsdelen); del b (stempling) er DX1b (§10).

Krav som dekkes (kravkart HF6): H6-DX01..DX03, H6-DX05..DX09 (kontrakten, ikke stemplingen), H6-CI27 (transport), H6-CI28 (typedelen), E1 #5 (eierskapshull `core.event-transport`), E1 #6, E2 #3 og E2 #5 (sporings-ID uten SDK).
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen leverandør, ingen OTel-/Langfuse-pakke, ingen ny avhengighet; sporings-ID er et åpent format (W3C Trace Context) generert med `node:crypto`.

## 1. Filene

| Hva | Fil | Test |
| --- | --- | --- |
| Sporings-ID (W3C-format uten SDK), `traceparent`, `childSpan`, kobling av eldre ID-er | `packages/contracts/src/trace-context.ts` | `packages/contracts/test/dx1-trace-context.test.ts` |
| Korrelasjonskontrakten (§25.2), serveravledet scope | `packages/contracts/src/correlation.ts` | `packages/contracts/test/dx1-correlation.test.ts` |
| Hendelsestype-registeret (én eier pr type, strengt nyttelastskjema, retensjonsklasse) | `packages/contracts/src/event-types.ts` | `dx1-event-types.test.ts`, `dx1-event-types-repo.test.ts` (register mot programindeksen) |
| EventEnvelope v2, innholds-digest, `upgradeEventEnvelope`/`downgradeEventEnvelope` | `packages/contracts/src/event-v2.ts` | `packages/contracts/test/dx1-event-v2.test.ts` |
| Skjema: v2-kolonner, `seq`, `tx_id`, utløser, `event_consumer_cursors` | `modules/core/src/db/migrations/250_event_envelope_outbox.sql` | `modules/core/test/dx1-migration-250.test.ts` |
| Skriving (`appendEventV2`) og levering (`consumeEvents`, `skipBlockedEvent`, `readConsumerCursor`) | `modules/core/src/services/event-outbox.ts` | `dx1-outbox-append.test.ts`, `dx1-outbox-consume.test.ts`, `dx1-v1-parity.test.ts` |
| DB-hjelper for testene | `modules/core/test/support/dx1-db.ts` | (brukes av alle DB-testene over) |

Barrelene: fire eksportlinjer i `packages/contracts/src/index.ts` og én i `modules/core/src/index.ts`. `event.ts`, `run-correlation.ts`, `event-writer.ts`, `audit-writer.ts`, `secret-scan.ts` og `policy-audit-sink.ts` er IKKE endret.

## 2. Kontrakten

**Korrelasjon (`correlation.ts`).** `CorrelationContext` er en `.strict()` Zod-kontekst med §25.2-feltene som ID-trygge, typede felt (`[A-Za-z0-9._:-]`, maks 128). Minimum er `trace_id` + `span_id` + `component_id` + `operation`.
Det finnes ingen fritekst-, innholds- eller hemmelighetsfelt. `component_id` har programindeksens format (bevisst kopi med paritetstest), `error_code` må finnes i DX0-registeret, `ev_capability_id`/`learned_method_version`/`expert_version`
er reservert (nullable). **Scope (tenant, person, minneområde, økt, miljø) er serveravledet:** `buildCorrelationContext(identity, input, server)` tar det fra `IdentityContext` og serverens fakta; `CorrelationInputSchema` har ingen scope-felt,
så en klient som sender dem får HELE kallet avvist (et forsøk på å påstå en annen tenant er et signal). Feil bærer kun stier og koder, aldri verdier.

**Sporings-ID (`trace-context.ts`).** `trace_id` = 32 små heksadesimale tegn, `span_id` = 16, aldri alle-null. `traceparent` = `00-<trace>-<span>-<flagg>` (55 tegn): kun versjon `00`; `ff`, store bokstaver, feil lengde og alle-null avvises;
flaggene bevares. `childSpan` gir samme trace, nytt span og `parent_span_id` = forelderens span. `legacyTraceToW3c`/`runCorrelationToContext` kobler dagens `trace-<uuid>`/`sched-...`-ID-er DETERMINISTISK (sha256) uten å endre de gamle
(en allerede gyldig W3C-ID returneres uendret: idempotent). Tilfeldighet er injiserbar (`RandomSource`) så egenskapstestene kjører med fast seed.

**EventEnvelope v2 (`event-v2.ts`).** `.strict()`, `envelope_version: 2`. Nyttelasten er enten en TYPET nyttelast for en REGISTRERT type (maks 8192 UTF-8-byte ved skriving) eller en scoped ref `{kind, id}` (lukket liste over Jarvis' egne lagre): aldri begge,
aldri ingen, og det finnes ingen felt for rått innhold. `observed_at` kan ikke ligge mer enn 5 s før `occurred_at`. Aktør er `user:|service:|device:` + id. `dedupe_key` lagres i den eksisterende `idempotency_key`-kolonnen.
`eventContentDigest` (sha256 over kanonisk JSON av innholdsfeltene, uten `event_id`, `observed_at`, sporing og `dedupe_key`) er innholdets identitet: samme nøkkel med SAMME digest er en retry, ANNET digest er en konflikt. Kanoniseringen sorterer nøkler (kodeenhetsrekkefølge), dropper `undefined` og bruker `JSON.stringify` for tall og tekst;
Unicode-normalisering gjøres IKKE (NFC og NFD er ulikt innhold, digesten identifiserer bytene), og `-0` skrives som `0` (JSON har ingen negativ null). Digesten sjekkes også ved lesing (en rad som ikke stemmer med sin egen digest blokkerer konsumenten).
`upgradeEventEnvelope` gir en v2-VISNING av en v1-rad (kun de registrerte legacy-typene; syntetisk, deterministisk sporing `hash("dx1:v1:" + event_id)`); `downgradeEventEnvelope` er tapsfri eller avviser med en sortert liste over det v1 ikke kan bære.
Strenger og nøkler med NUL eller enslige surrogathalvdeler avvises FØR databasen (`isStorableText`): Postgres `jsonb` avviser dem, og i en kallers transaksjon ville feilen også forgiftet den.

**Registeret (`event-types.ts`).** Elleve typer: de åtte eksisterende (`council_*`, `collaboration_*`, eier `core.model-gateway`, `legacy`: begrenset JSON-objekt med høyst 256 nøkler og 1 MiB, nøyaktig én eldre `source`-streng), de to DX1-eide
App B-typene `TaskCompleted` og `CorrectionReceived` (eier `core.event-transport`, `typed`: kun refs, enum, tall og ISO-tid) og `OperationalGateChanged` (eier `program.operational-gates`, `external`: avgrenset JSON; den autoritative kontrakten er PG3s).
Hver type har NØYAKTIG én eier; ukjent type (også en som bare er planlagt i programindeksen) er avvist i en v2-konvolutt. Retensjonsklassene (`full_evidence`, `standard`, `sampleable`) er kun ETIKETTER: oppbevaringsvinduene er en eierbeslutning
(HF6 E2 #6, Q-forslag i §11), og ingenting her sletter eller teller dager. At registeret og `events_out` i `config/program/components/*.json` sier det samme, er en repo-test med selvtest.

## 3. Lagring og migrasjon 250 (forover-only)

`events` utvides ADDITIVT (ingen kopi, ingen ny meldingsmotor, CANONICAL §1.2). Nye NULLABLE kolonner: `envelope_version`, `trace_id`, `span_id`, `parent_span_id`, `observed_at`, `payload_schema_version`, `actor_ref`, `payload_ref`,
`causal_parent_event_id`, `memory_space_id`, `component_id`, `content_digest`. Pluss to leveringskolonner som databasen fyller: `seq bigint GENERATED ALWAYS AS IDENTITY` (globalt unik via `events_seq_key`) og `tx_id xid8 NOT NULL DEFAULT pg_current_xact_id()`.

- **`events_envelope_v2_ck`:** enten er ALLE v2-felt NULL (en v1-rad), eller `envelope_version = 2` og alle påkrevde v2-felt er gyldige (formater, ikke alle-null, forelder ≠ seg selv, `payload_ref` krever `payload = '{}'`).
  SQL-felle funnet rød-først: en CHECK som evalueres til NULL slipper gjennom, så v2-grenen er pakket i `COALESCE(..., false)` (et delvis utfylt v2-sett uten `envelope_version` passerte i første utkast).
- **`events_stamp_tx_trg`** (BEFORE INSERT): `tx_id` stemples alltid med innsettende transaksjons-ID; ingen skriver (heller ikke runtime-rollen) kan sette en egen verdi og dermed skjule en hendelse eller omorganisere leveringen.
- **`event_consumer_cursors`** (`-- jarvis-class: ... ORG_OWNED`): `(tenant_id, consumer_id)` med `last_tx`, `last_seq`, `blocked_event_id`, `attempts`, `blocked_at`, `last_error_class`. RLS ENABLE + FORCE, ett FOR ALL-policy med WITH CHECK på
  `jarvis.tenant_id`; `jarvis_app` har kun SELECT/INSERT/UPDATE (aldri DELETE/TRUNCATE).
- **Bevist mot ekte Postgres 16 med runtime-rollen** (`dx1-migration-250.test.ts`): ALTER av den append-only `events`-tabellen (FORCE RLS, trigger `forbid_mutation`) virker; eksisterende rader er byte-identiske etter migrasjonen; v2-kolonnene er NULL på dem;
  `seq`/`tx_id` er fylt og leverbare; append-only og RLS er uendret; en forfalsket `tx_id` overstyres; en rullet tilbake transaksjon brenner et `seq`-nummer (hull er harmløse).

**Låsing, omskriving og rekkefølge for gamle rader.** `ADD COLUMN ... GENERATED ALWAYS AS IDENTITY` SKRIVER OM hele `events` under ACCESS EXCLUSIVE-lås (testet: `relfilenode` endres): ingen lesing eller skriving av `events` er mulig mens migrasjonen kjører, og varigheten er proporsjonal med tabellstørrelsen
(en personlig assistent har en liten tabell, sekunder; migratoren kjører før appen tar trafikk). `tx_id` får `pg_current_xact_id()` (STABLE, ikke volatil): alle eksisterende rader får DEN ENE verdien (migrasjonens transaksjon), uten at kolonnen gir en egen omskriving utover identitetens. Eldre rader får `seq` i
FYSISK rekkefølge ved omskrivingen, som for en append-only tabell uten gjenbruk av ledig plass er innsettingsrekkefølgen (testet), men ikke garantert lik `recorded_at`-rekkefølgen; den er deterministisk og uforanderlig etterpå, og kun rekkefølgen av gamle v1-rader blant seg selv berøres.

**Rollback-vurdering.** Migratoren har ingen ned-migrasjoner. Rollback = ignorer: ingenting leser kolonnene eller tabellen uten `appendEventV2`/`consumeEvents`, som ikke er koblet til noen kjøretid. Kolonnene og tabellen kan stå urørt ved tilbakerulling av koden.
Ingen data i `events` er endret, ingenting slettes, og det finnes ingen retensjon eller opprydding her (egen eierbeslutning). Migrasjonsfilen er ren ASCII (WIN1252-sikker; kontrollert med `grep -nP '[^\x00-\x7F]'` og `d124-migration-encoding.test.ts`).
**Låsetimeout.** Migrasjonen starter med `SET LOCAL lock_timeout = '10s'`. Migratoren kjører hver fil i `BEGIN ... COMMIT`, så innstillingen gjelder kun den transaksjonen (sesjonen påvirkes ikke). Venter `ALTER TABLE events` på en åpen transaksjon, feiler migrasjonen etter 10 s og kan kjøres på nytt, i stedet for å stå i kø
foran og blokkere ALLE skrivere til `events`. (Kjøres filen utenfor en transaksjon, f.eks. `psql -f` uten `-1`, har setningen ingen effekt.) Låsetimeouten gjelder ventetid på lås, ikke selve omskrivingen (sekunder).

## 4. Skriving: `appendEventV2(poolOrClient, input, options)`

- **Pool = egen tenant-transaksjon; klient = KALLERENS transaksjon** (transaksjonell utboks: hendelsen committer eller ruller tilbake sammen med forretningsskrivingen). En klient MÅ ha tenant-kontekst: uten den feiler skrivingen LUKKET (`DB_DATA.RLS_DENY`),
  en kontekst for en annen tenant er `SECURITY.CROSS_TENANT_ESCAPE`. Forhåndssjekken er diagnose; RLS (WITH CHECK) er bakstopperen (testet ved å lure forhåndssjekken).
- **Validering FØR databasen** (`parseEventEnvelopeV2`): struktur, registrert type, skjemaversjon, 8 KB, typet nyttelast, lagringsbar tekst og tidsstempler fra `0001-01-01T00:00:00Z` (ISO-året 0000 finnes ikke i Postgres; kontrakten avviser det med `instant_out_of_range`).
  En forventet feil når aldri databasen og forgifter ikke kallerens transaksjon. Den validerte konvolutten KOPIERES (`structuredClone`) rett etter valideringen, så vakt, digest og INSERT ser samme innhold selv om kalleren endrer sitt eget objekt etterpå
  (legacy-/external-nyttelasten kopieres ikke av skjemaet); en nyttelast som ikke lar seg klone (en `Proxy`) er `envelope_invalid`.
- **Nyttelastvakt (port `PayloadGuard`).** Standard er SEC2s strukturerte skanner (`scanStructuredForSecrets`) over ALLE ID-lignende felt (`dedupe_key`, aktør, `task_id`, `session_id`, ref-ID) og hele nyttelasten (nøkler og verdier). Et funn AVVISER hendelsen (`SECURITY.EXFILTRATION_ATTEMPT`), aldri redigering;
  en vakt som kaster avviser også (`WORKER_INFRA.STATE_UNKNOWN`, lukket). Feil og revisjon bærer kun funntyper, aldri verdier: revisjonen av en avvisning (`event.append_rejected`) kopierer kun ID-er (person, økt, oppgave) som hver for seg består vakten (ellers ville `audit_events` lagret det som ble avvist; personen faller da tilbake til `system`).
  **`options.guard` ERSTATTER standardskanneren** (legger ikke til): en injisert vakt må selv dekke det skanneren dekker. Kjente grenser arves fra skanneren (§9).
- **Idempotent på `(tenant_id, dedupe_key)`:** samme nøkkel og samme digest gir `duplicate` med den første radens `event_id`; ANNET innhold gir en eksplisitt `conflict` (`DB_DATA.DUPLICATE_DATA`), aldri et stille duplikat. En eksisterende v1-rad med samme
  nøkkel (`existing_row_is_v1`) og samme `event_id` med annen nøkkel (`event_id_taken`) er også konflikter. Konflikter og avvisninger revideres (`event.dedupe_conflict`, `event.append_rejected`) uten nyttelast, bak et savepoint så kallerens transaksjon ikke velter.
  `ON CONFLICT` har KUN `(tenant_id, idempotency_key)` som mål; `event_id` (global primærnøkkel) er en egen konflikt, og andre unikhetsbrudd (`events_seq_key`) skjules aldri som konflikt (se under).
- **Uventede databasefeil (fiks-runde 1).** Hele INSERT-en går under et savepoint (`dx1_outbox_insert`; en klient uten åpen transaksjon, 25P01, trenger det ikke og går uten): en databasefeil rulles tilbake til savepointet FØR den tolkes, så **kallerens transaksjon er brukbar etterpå** også etter en uventet feil.
  Tolkningen: `events_pkey` (`event_id` er opptatt, også når raden tilhører en annen tenant som RLS skjuler) = konflikten `event_id_taken` (et RESULTAT, revidert); SQLSTATE-klasse 22 (data exception: 22008, 22P05, 22P02 ...: en verdi kontrakten burde ha avvist) og alle andre unikhetsbrudd (`events_seq_key`: identitetssekvensen ligger bak dataene,
  f.eks. etter en restore uten `setval`) KASTES som `db_constraint_violation` (`DB_DATA.CONSTRAINT_VIOLATION`) med SQLSTATE (`pg_22008`) eller begrensningsnavn (`unique:events_seq_key`) som token i `issues`, aldri en rå databasefeil og aldri en falsk konflikt; `42501` = `rls_denied`, `23514` = `db_constraint_violation`; alt annet
  (tilkobling, `40001`, `40P01`, tidsavbrudd) kastes URØRT så kalleren kan prøve på nytt. Kostnaden er én subtransaksjons-xid pr skriving: en transaksjon med mer enn 64 skrivinger flyter over subxid-bufferen i andres øyeblikksbilder (tregere oppslag så lenge den er åpen, aldri feil resultat).
  Rettelse av sekvensen: `SELECT setval('events_seq_seq', (SELECT max(seq) FROM events));` som superbruker.
- Feil er `EventOutboxError` med stabile DX0-koder (ingen nye koder; `EVENT_OUTBOX_ERROR_CODES` er testet mot registeret).

## 5. Levering: `consumeEvents(pool, tenantId, consumerId, handler, {limit, retryBlocked})`

**Pull med en markør pr (tenant, konsument); ingen LISTEN/NOTIFY.** Hver levering er ÉN transaksjon som kjører handleren OG flytter markøren: en krasj gir ingen markørflytt og ingen delvis virkning, og hendelsen leveres på nytt (**handlere MÅ være idempotente på `event_id`**).
Handleren får `{ client }` i den samme tenant-transaksjonen (RLS gjelder); den skal ikke kalle `BEGIN`/`COMMIT`/`ROLLBACK` eller frigi klienten (gjør den det, feiler kallet i stedet for å flytte markøren utenfor transaksjonen).

**xmin-horisonten (hvorfor en ren seq-markør taper rader).** `seq` er rekkefølgen en rad fikk nummeret sitt i, ikke rekkefølgen den ble synlig i. Eksempel: transaksjon A setter inn en rad (seq 10) og er fortsatt åpen; transaksjon B setter inn seq 11 og committer.
En konsument med en ren seq-markør leser 11 og flytter markøren til 11; når A committer, ligger raden med seq 10 BAK markøren og leveres aldri. Derfor leses kun rader med `tx_id < pg_snapshot_xmin(pg_current_snapshot())` (alle lavere transaksjoner er ferdige:
committet eller avbrutt, og ingen ny rad kan dukke opp under horisonten), i `(tx_id, seq)`-rekkefølge, og markøren er `(last_tx, last_seq)`. Horisont og rader leses i ÉN setning (samme snapshot). I eksempelet holdes B tilbake til A er ferdig; så leveres A (lavere tx_id) først, så B.
Bevist i `dx1-outbox-consume.test.ts` (K8 a) inkludert at rekkefølgen er `(tx_id, seq)` og ikke `seq`, og at mutanten «ren seq-markør uten horisont» drepes (§8).

**Kjent begrensning (forsinkelse, aldri tap).** En langvarig åpen transaksjon (også en glemt `idle in transaction`, en forlatt `PREPARE TRANSACTION` eller en replikasjonsslot som holder xmin) holder horisonten tilbake for ALLE konsumenter i databasen: levering forsinkes til den er ferdig, men ingenting tapes.
Overvåk eldste åpne transaksjon (`pg_stat_activity.xact_start`, `pg_prepared_xacts`) når utboksen kobles til (DX1b).

**`tenantId` er kallerens tillit** (som `withTenantTransaction`): `consumeEvents(pool, tenantId, ...)` setter `jarvis.tenant_id` til argumentet, og RLS isolerer deretter. En konsument som får en annen tenants id, opererer på den tenantens rader: tenant-bindingen er konfigurasjonen til planleggeren (DX1b), ikke noe funksjonen kan avgjøre.
`skipBlockedEvent` krever derimot at `actor.tenant_id` er konsumentens tenant. `xid8` er 64 bit (epoke inkludert): ingen wraparound i praksis; sammenligningene gjøres i SQL, aldri som JavaScript-tall.

**Eksklusivitet og dødlås.** Markørraden låses `FOR UPDATE SKIP LOCKED` (aldri ventende lås: ingen konsument venter på en annen, og `ensureCursor`/skip bruker `ON CONFLICT DO NOTHING`/`SKIP LOCKED`, så markørlåser gir ingen dødlås mellom konsumenter; handlerens egne skrivinger er handlerens ansvar): en samtidig konsument med samme id får `busy` umiddelbart og kjører aldri parallelt (en hengende handler holder låsen; håndhev tidsavbrudd på tilkoblingen når den kobles til). Ulike konsument-id-er er uavhengige og får hver sin komplette strøm.

**Gift (poison): blokkert, aldri auto-hopp.** Feiler handleren, rulles den hendelsens virkning tilbake (savepoint), markøren STÅR, og `blocked_event_id`/`attempts`/`blocked_at`/`last_error_class` settes; `event.consumer_blocked` auditeres én gang pr hendelse.
Feilklassen er et BEGRENSET token (`[A-Za-z][A-Za-z0-9_.:-]{0,79}`: en `code` eller et `name`, `pg_<SQLSTATE>`, ellers `unknown_error`; et token som ser ut som en hemmelighet erstattes), aldri feilmeldingen. Neste kall prøver samme hendelse på nytt
(`attempts` øker; lykkes den, ryddes blokkeringen og `event.consumer_recovered` auditeres); `retryBlocked: false` rapporterer blokkeringen uten å kalle handleren, så planleggeren selv kan trappe ned (DX1b). **Eneste vei FORBI** en hendelse som ikke lar seg behandle er
`skipBlockedEvent(pool, tenant, consumer, { event_id, reason, actor })`: bundet til nøyaktig den blokkerte (og neste) hendelsen, aktøren MÅ ha konsumentens tenant og være en navngitt aktør (aldri `system`), begrunnelsen (1-500 tegn, én linje) skannes for hemmeligheter, og
`event.consumer_skipped` skrives i SAMME transaksjon. Skippen gjelder kun den konsumenten. Hvem som FÅR skippe er policy-lagets avgjørelse (DX1b); funksjonen krever kun sporbarhet.
Rader som ikke lar seg lese blokkerer likt (`stored_row_invalid:<årsak>`): uregistrert eller ikke-legacy v1-type, feil eldre kilde, `source` ≠ `component_id`, digest som ikke stemmer med innholdet, konvolutt som ikke består det strenge skjemaet.

**v1-rader** (`envelope_version` NULL) leveres også, i v2-visning via `upgradeEventEnvelope` (`stored_envelope_version` 1 = sporingen er syntetisk). `limit` er et heltall 1..1000 (standard 100); `drained` = køen tom, `limit` = grensen nådd, `blocked`, `busy`.
Posisjoner (`tx_id`, `seq`) gis som DESIMALTEKST (xid8/bigint overstiger 2^53): sammenlign dem aldri som tall i JavaScript.

**Ytelse (målt, delt sandkasse, ikke et løfte).** Ca. 6-9 ms pr levert hendelse og konsument (7-8 runder pr hendelse: `BEGIN`, tenant-kontekst, lås, neste hendelse, `SAVEPOINT`, handler, markørflytt, `COMMIT`); 10 000 rader leveres komplett og i databasens egen `(tx_id, seq)`-rekkefølge på ca. 90 s.
Leveringsspørringen bruker kun `events_delivery_idx` (testet med EXPLAIN; en tidligere `EXISTS`-vakt ga en sekvensiell skanning for hver levering og ble rettet).

## 6. Restore-fare (funn): xid-telleren hører til klyngen, og en FULL restore bevarer `tx_id` ordrett

Repoets backup er logisk: `pg_dump -Fc` av hele databasen (`ops/backup/lib/backup.mjs`) og `pg_restore --exit-on-error` inn i en TOM database (`ops/backup/lib/restore-verify.mjs`). I en slik restore opprettes utløserne ETTER dataene (post-data), så `COPY` utløser IKKE `events_stamp_tx_trg`:
`events.tx_id` og `event_consumer_cursors.last_tx` kommer ORDRETT fra kildeklyngen. En ny klynge starter xid-telleren lavt, så verdier fra en eldre klynge ligger «i fremtiden» (≥ `pg_snapshot_xmax`): en slik markør ville stått stille for evig (ingen rad er «større»), og rader «fra fremtiden» kunne blitt levert i feil rekkefølge.
**Rettelse (fiks-runde 1):** byggerrapporten og migrasjonens kommentar påsto først at utløseren normaliserer restaurerte rader. Det gjelder KUN en `--data-only`-restore inn i et ferdig migrert skjema (utløseren finnes under `COPY`: radene får restore-transaksjonens xid, markørene normaliseres fortsatt ikke), ikke slik repoets backup gjenoppretter.
Den korrekte regelen er bevist med to ekte klynger og repoets egen restore-form i `dx1-migration-250.test.ts` (`tx_id`, `seq` og markør er identiske etter `pg_dump -Fc` -> `pg_restore`, og `consumeEvents` feiler lukket); den gamle data-only-testen er beholdt med riktig tittel.

1. **Vakt.** `consumeEvents` og `skipBlockedEvent` feiler LUKKET med `xid_horizon_regression` (`DB_DATA.CORRUPT_DATA`) når `last_tx ≥ xmax` eller en synlig rad i tenanten har `tx_id ≥ xmax` (en rad som er synlig for et snapshot kan aldri ha en xid ≥ xmax i en frisk klynge). Ingenting leveres og ingenting endres:
   ingen tap, men **levering er nede for alle tenants med hendelser (også for nye konsumenter) til operatøren har rettet det**.
2. **Radene MÅ normaliseres, og det skjer FØR produsentene startes** (obligatorisk, ikke et valg: en full restore bevarer kildens `tx_id`, så `--disable-triggers`-grenen er i praksis standarden). Som superbruker, i én transaksjon, utenfor appen:
   `BEGIN; ALTER TABLE events DISABLE TRIGGER events_append_only; UPDATE events SET tx_id = pg_current_xact_id() WHERE tx_id >= pg_snapshot_xmax(pg_current_snapshot()); ALTER TABLE events ENABLE TRIGGER events_append_only; COMMIT;`
   (testet i `dx1-outbox-consume.test.ts` og `dx1-migration-250.test.ts`). Alle normaliserte rader får den ene transaksjonens xid og leveres i `seq`-rekkefølge. En NY konsument (aldri levert noe) trenger ikke mer enn dette.
3. **Markørene normaliseres IKKE av noe** og må settes om for hver eksisterende konsument. Velg ÉN:
   - **Oppskrift 1 (standard, alltid trygg): nullstill og gjenta.** Handlere er idempotente på `event_id`, så alt leveres på nytt: `UPDATE event_consumer_cursors SET last_tx = '0'::xid8, last_seq = 0, blocked_event_id = NULL, attempts = 0, blocked_at = NULL, last_error_class = NULL WHERE tenant_id = '<tenant>' AND consumer_id = '<konsument>';`
     Også hendelser som ble skrevet mellom restore og normalisering leveres (bevist: 7 av 7, de nye først, så de gamle).
   - **Oppskrift 2 (uten gjentakelse): rebase markøren** til posisjonen til konsumentens siste leverte hendelse i den NYE nummereringen: `UPDATE event_consumer_cursors c SET last_tx = e.tx_id, last_seq = e.seq FROM events e WHERE e.event_id = '<siste leverte event_id>' AND e.tenant_id = c.tenant_id AND c.tenant_id = '<tenant>' AND c.consumer_id = '<konsument>';`
     **Forutsetning (ellers tap): ALLE produsenter har vært stoppet fra restoren startet til både normaliseringen (punkt 2) og rebasen er ferdige.** Normaliseringen gir de gamle radene en NYERE `tx_id` enn alt som er skrevet siden restoren; en hendelse skrevet i mellomtiden ligger derfor BAK den rebasede markøren og leveres ALDRI (bevist i
     `dx1-outbox-consume.test.ts`: 0 av 3 nye hendelser levert; med forutsetningen oppfylt leveres alt etter rebasen). Er du ikke SIKKER på at ingen produsent har skrevet, bruk oppskrift 1.
4. **Gjenstående risiko:** hvis ingen konsument kjører (og radene ikke er normalisert) før den nye klyngens xid-teller har passert en gammel `last_tx`, ser markøren gyldig ut igjen og hendelser skrevet i mellomrommet kan hoppes over. Kjør derfor alltid punkt 2 og 3 som del av enhver restore, før produsentene starter (eierhandling, §12), og kjør en konsument rett etter restore.
5. **DEFERRED (herding):** bind markører og rader til klyngeidentiteten (`pg_control_system().system_identifier`), så en restore fra en annen klynge oppdages ved identitet og ikke bare ved at xid-en tilfeldigvis er større enn telleren (Q-forslag i §11). I dag oppdager vakten kun xid >= xmax.
6. **Sekvensen:** `pg_dump` tar med `setval` for identitetssekvensen `events_seq_seq`, så nye hendelser får `seq` over de restaurerte (testet). Står sekvensen bak dataene (f.eks. en manuell COPY-restore uten `setval`), kastes `db_constraint_violation` med token `unique:events_seq_key` i stedet for å skjules som en konflikt; rett med `SELECT setval('events_seq_seq', (SELECT max(seq) FROM events));`.

## 7. Sikkerhetsflater (til reviewer)

| Flate | Hvor | Hva som vokter den |
| --- | --- | --- |
| Tenant-isolasjon ved skriving | `event-outbox.ts`: `assertTenantContext`, `insertAndResolve` | forhåndssjekk + RLS WITH CHECK (`rls_denied` ved 42501); testet i klient- og pool-modus |
| Tenant-isolasjon ved levering | `event-outbox.ts`: `inOutboxTransaction` (setter `jarvis.tenant_id`), `consumeStep` | RLS på `events` og `event_consumer_cursors`; markører kan ikke leses/skrives på tvers (testet A/B) |
| Hemmeligheter i nyttelast og ID-felt | `event-outbox.ts`: `secretScanPayloadGuard`, `guardSubject` (dedupe_key, aktør, `task_id`, `session_id`, ref-ID, nyttelast) | SEC2-skanner, avvis ved funn, lukket ved feil; sink-baseline `events` = verified |
| Hemmeligheter i revisjonen av en avvisning | `event-outbox.ts`: `rejectionAuditIds` | person/økt/oppgave kopieres til audit-kolonnene kun når hver ID består vakten OG standardskanneren; ellers `system`/utelatt (L1) |
| Vakt/digest og INSERT ser samme innhold | `event-outbox.ts`: `detach` (`structuredClone`) | kopi rett etter parse; Proxy = `envelope_invalid` (L2) |
| Uventede databasefeil på INSERT | `event-outbox.ts`: `classifyInsertFailure`, `openInsertSavepoint`, `insertAndResolve` | savepoint + tolkning (klasse 22 og unikhetsbrudd = `db_constraint_violation`, `events_pkey` = konflikt, resten uendret); `ON CONFLICT (tenant_id, idempotency_key)` (MEDIUM-2, L3) |
| Låsing ved migrasjon | `250_event_envelope_outbox.sql`: `SET LOCAL lock_timeout` | testet i `dx1-migration-250.test.ts` (h) |
| Hemmeligheter i feilklasse og skip-begrunnelse | `errorClassOf`, `usableClassToken`, `validateSkipInput` | begrenset token + `scanForSecrets`; meldinger lagres aldri |
| Leveringsintegritet (ingen tapte rader) | `NEXT_EVENT_SQL` (horisont, `(tx_id, seq)`), `consumeStep` (én transaksjon) | K8 a-g, mutanter K01-K03, K06 |
| Ingen forfalsket `tx_id` | `events_stamp_tx()` | utløser; testet med forfalsket verdi |
| Audit av skip/blokkering | `writeAudit` i samme transaksjon | `event.consumer_blocked/recovered/skipped` |
| Restore-vakt | `NEXT_EVENT_SQL` (`guard`) | `xid_horizon_regression` |

## 8. Tester og mutanter

Kommandoer (DB-testene MÅ kjøres som OS-brukeren `postgres`: embedded Postgres nekter root; maks 2 arbeidere):

```
pnpm exec vitest run packages/contracts/test/dx1-*.test.ts
pnpm exec vitest run modules/core/test/dx1-migration-250.test.ts modules/core/test/dx1-outbox-append.test.ts modules/core/test/dx1-outbox-consume.test.ts modules/core/test/dx1-v1-parity.test.ts
```

**Fiks-runde 1 (2026-12-02, uavhengig review: 0 HIGH / 2 MEDIUM / 6 LOW / 6 INFO).** Alle MEDIUM og LOW er rettet (rød-først mot forrige tipp `cd6a75fb` der det lot seg gjøre: 18 røde tester før fiksene), INFO er dokumentert (§9, §11). Resultat etter runden (sandkassen): 201 rene kontrakttester (+1 todo) og 128 DB-tester
(migrasjon 24, skriving 56, levering 43, v1-paritet 5); hele `packages/contracts/test` 35 filer / 1092 tester (+1 todo); den avgrensede kjernekjøringen (`dx1-*`, `wpsec2-*`, `mc8a-*`, `d124`, `d395`, `d420`, `data-foundation`) 33 filer / 1048 tester; `modules/erasure/test` + `modules/model-gateway/test` + `apps/api/test/wph2-privacy-center-db.test.ts` 76 filer / 1184 tester;
MCE0 B-L5-tripwiren (`modules/empire/test/tripwires.test.ts`, 81 tester) etter `pnpm install --offline --frozen-lockfile`; typecheck for alle pakker, `pnpm lint`, `pnpm check:containment`, `pnpm check:schema-classes` (static og static+catalog: 0 brudd) og gitleaks `origin/main..HEAD` er grønne. `apps/api/test` hele er IKKE kjørt av pakken (lead).
**37 NYE mutanter mot fiksene, alle 37 drept** (hver kjørt for seg i en kopi, drept av et navngitt test, ingen oppstartsfeil): år-0001-grensen (3), klasse 22 (4), vakt og revisjon over `task_id`/`session_id`/aktør (6), `structuredClone` (2), `ON CONFLICT`-målet og 23505-tolkningen (6), savepoint, 25P01 og klient-revisjon (4), xid-vakten i `skipBlockedEvent` (1),
oppskrift 2 og ekte full restore (3), `SAFE_KEY_NAME` (4), `JSON_MAX_DEPTH` (2) og `lock_timeout` (2). De fem testhullene fra reviewerens overlevende (C05, V19, Y05, O16, O39) er dermed lukket; reviewerens O06 (monotoniklausulen i `ADVANCE_CURSOR_SQL`) er EKVIVALENT og er den samme klausulen som K26 under.

Første runde (2026-12-01): 197 rene kontrakttester og 94 DB-tester (migrasjon 22, skriving 29, levering 38, v1-paritet 5) var grønne; hele `packages/contracts/test` (1088 tester) og hele `modules/core/test` (91 filer, 1924 tester) var grønne på det flettede treet. Mutasjonstesting er kjørt i en KOPI av worktreen (aldri i repoet) med et driverskript som erstatter eksakte tekststykker og kjører testgruppen:
**100 mutanter, 99 drept, 1 overlevende.** Områdene: trace/span-format og avvisningsgrenser, `traceparent`, `childSpan`, legacy-mapping, v1<->v2, envelope-valideringer, registerets én-eier-regel, JSON-grenser, dedupe/conflict, hemmelighetsvakt, xmin-horisonten (inkl. den klassiske
ren-seq-markøren uten horisont, og rekkefølge etter seq i stedet for `(tx_id, seq)`), markør-atomisitet (markør committet FØR handleren, handler uten savepoint, handler uten await), rad-lås (ingen lås; lås uten `SKIP LOCKED`), gift/skip (auto-hopp, forsøk som ikke økes, skip uten aktør-tenant, uten
hendelsesbinding, uten audit, med «system» som aktør), feilklasse, restore-vakten, uleselige rader, RLS/tenant, migrasjonen (CHECK uten `COALESCE`, utløser som ikke stempler, `seq` uten unik indeks, `GRANT DELETE`, `FORCE RLS` borte, `BY DEFAULT`) og v1-paritet. **Overlevende: K26**
(`ADVANCE_CURSOR_SQL` uten monotoniklausulen `(last_tx, last_seq) < ny posisjon`) er EKVIVALENT: leveringsspørringen gir kun rader STRENGT etter markøren mens raden er låst, så ingen vei kan regressere markøren (klausulen er et siste sikkerhetsnett i selve setningen). Tre mutanter var først testhull og er
lukket med nye tester (E08: nodegrensen var ikke testet eksakt; K33: «system» som skip-aktør; K11: skip bundet til både blokkert og neste hendelse, testet med en manipulert markør). Testene mot restore-oppskriftene (§6) og mot xmin-horisonten kjører mot ekte Postgres.

## 9. Kjente begrensninger

- **Forsinket levering ved langvarig åpen transaksjon** (§5). Aldri tap.
- **Restore** krever først normalisering av radene og så en markør-oppskrift (§6: en full restore bevarer `tx_id` ordrett, og oppskrift 2 mister hendelser hvis en produsent skriver mellom restore og normalisering); ingenting av dette er automatisert (kandidat til et verktøy, Q-forslag), og markør/rader er ikke bundet til klyngeidentitet (DEFERRED).
- **Hemmelighetsskanneren er en heuristikk (SEC2):** tall skannes ikke (et kortnummer lagret som JSON-tall slipper gjennom; 13-sifrede epoch-ms-tall ville ellers gitt ca. 11 % falske treff), frittstående hex/base64 uten nøkkelord flagges aldri, og Luhn-regelen kan treffe en 13-sifret TEKST som er et tidsstempel.
  Typede v2-nyttelaster har ingen fritekst, så risikoen gjelder legacy- og external-typene.
- **Ingen RLS på minneområde (`memory_space_id`) på `events`:** kolonnen er en etikett (tenant-RLS gjelder). Rom-RLS på hendelser er en egen beslutning (Q-forslag).
- **Rader slettes aldri:** ingen retensjon eller opprydding (E2 #6). `events` er append-only; v2-kolonnene bærer `actor_ref` (peker til en person) og er oppført i behandlingsoversikten (`docs/security/PROCESSING_INVENTORY.md`).
- **Tilgangen til markørtabellen (I1, reviewer):** databasen håndhever IKKE «skip kun via `skipBlockedEvent`». Runtime-rollen kan UPDATE-e en markør (kreves for å flytte den) og dermed hoppe over hendelser uten audit ved å skrive direkte (bekreftet av reviewer: 0 nye audit-rader), og `OVERRIDING SYSTEM VALUE` på `events.seq` er tillatt for INSERT-rettigheten
  (`seq` er kun et sorteringsledd innen en transaksjon, `tx_id` stemples uansett). Det er samme tillitsnivå som resten av tenant-koden; `skipBlockedEvent` er den revisjonssporede veien, og en superbruker kan alltid overstyre (`session_replication_role`). **DEFERRED:** en BEFORE UPDATE-utløser på `event_consumer_cursors` (monoton markør, flytt kun med en transaksjonslokal GUC som bare `skipBlockedEvent`/`consumeEvents` setter) når DX1b kobler til.
- **Aktør-personen i `skipBlockedEvent` verifiseres ikke (I2):** funksjonen krever en navngitt aktør i riktig tenant (aldri `system`), men sjekker ikke at personen finnes eller er medlem (revisjonen kan få en `person_id` som ikke er en kjent person). Tenant-sjekken og bindingen til blokkert + neste hendelse holder. Policy-gaten (hvem FÅR skippe) er DX1b.
- **Leveringshorisonten er et join-filter, ikke en indeksgrense (I3):** en tom poll koster O(antall rader over horisonten) i tenanten (reviewer målte 61-79 ms pr poll med 200 000 usynlige rader, lineært). Fiks ved behov: horisonten som initplan (`e.tx_id < (SELECT pg_snapshot_xmin(pg_current_snapshot()))`). Én hengende handler eller åpen transaksjon holder horisonten for ALLE konsumenter og alle tenants (§5).
- **Ukjent tenant og samtidige skrivere under REPEATABLE READ/SERIALIZABLE (delta-review NF-3/NF-5, INFO):** en hendelse for en tenant som ikke finnes gir en rå `23503` (utenfor `classifyInsertFailure`, som bevisst kun mapper klasse 22, `23514` og unikhetsbrudd); samtidige skrivere av SAMME `(tenant, dedupe_key)` under REPEATABLE READ/SERIALIZABLE får `40001` (kastes uendret så kalleren kan prøve på nytt) i stedet for `duplicate`; ingen tap, alltid nøyaktig én rad.
- **Rolle-default REPEATABLE READ (I4):** hvis runtime-rollen satt `default_transaction_isolation = 'repeatable read'`, ville samtidige konsumenter med samme id fått serialiseringsfeil (`40001`) i stedet for `busy`; reviewer fant ingen tap og ingen dobbeltlevering (40/40 levert), men kallere må da prøve på nytt. Rollen bruker i dag READ COMMITTED (standard).
- **Mindre forhold (I5):** `event_id` er global primærnøkkel, så en annen tenant kan se at en UUID er tatt (`conflict/event_id_taken`; ingen rad eller innhold avsløres; UUID-er er tilfeldige). `content_digest` er uversjonert: endres `eventContentDigest` i fremtiden, blir alle v2-rader gift for konsumenten, så en digest-versjon MÅ innføres før kanoniseringen endres.
  `occurred_at` inngår i digesten: en retry med ny klokke er en `conflict`, ikke en `duplicate`, så produsenter må gjenbruke samme `occurred_at` ved retry. `downgradeEventEnvelope(upgradeEventEnvelope(v1))` mister `recorded_at` når `recorded_at < occurred_at` (visningen løfter `observed_at` til `occurred_at`).
- **Skannergrenser (I6, SEC2):** base64, hex, reversert, url-kodet tekst, et token delt over NESTEDE søsken, e-postadresser, telefonnummer og fødselsnummerformet tekst i en legacy-nyttelast slipper gjennom skanneren (bekreftet av reviewer). Ikke DX1-spesifikt; se `docs/runbooks/WPSEC2_SECRET_SCAN.md` §5. Typede nyttelaster har ingen fritekst.
- **Uventet databasefeil i klient-modus:** rulles tilbake til savepointet og kastes (stabil DX0-kode for klasse 22 og unikhetsbrudd, ellers uendret), så kallerens transaksjon er brukbar; kostnaden er én subxid pr skriving (§4).
- **Handler-tidsavbrudd håndheves ikke her:** en hengende handler holder markørlåsen (andre får `busy`). Tilkoblingens `statement_timeout`/`idle_in_transaction_session_timeout` settes ved kobling i DX1b.
- **Hastighet:** se §5; ikke dimensjonert for høy rate (en personlig assistent har lav hendelsesrate).
- **Ingen CI0-konformitet ennå:** `CI_EVENT_CATALOG` (CI0) er ikke flettet; konformitetstesten for `TaskCompleted`/`CorrectionReceived` er DEFERRED (`it.todo` i `dx1-event-types-repo.test.ts`); den som flettes sist legger den til.
- **En pinnet teller endres av enhver pakke som legger til en tabell** (flettekonflikt-hotspot): `mc8a-schema-classes-static.test.ts` (sammendragslinjen). `packages/contracts/test/program-index-fix1-sql.test.ts` er frysepunktbasert (pinner det eksakte tallet 182 kun for migrasjonene til og med nr. 148, og krever «minst 182» for resten) og berøres ikke av nye tabeller.

## 9b. Hva som er DEFERRED (ikke bygd her)

Stempling og kobling i `gateway.ts`, `server.ts`/`main.ts`, `conversation.ts`/`model-gateway.ts`, scheduler, worker; kolonner på `audit_events`/`tool_executions`/`policy_decisions`/`cost_events`; ALS-bærer (`withCorrelation`); flagg; konsumenter og projektorer (CI1b/DX3);
produsentkobling for `TaskCompleted`/`CorrectionReceived`; retensjons- og oppryddingsjobb; LISTEN/NOTIFY; OTel/Langfuse/leverandør. Alt dette er DX1b eller andre pakker.

## 10. DX1b (neste del, etter T1, SEC2 og AUTH2a)

1. Stemple trace/span i `gateway.ts` (verktøykjøring), `server.ts` (auth: trace fra innkommende `traceparent` eller ny), `conversation.ts`/`model-gateway.ts` (erstatter `trace-<uuid>`-generering via `runCorrelationToContext`), `policy-audit-sink.ts`, scheduler og worker.
2. Kolonner for korrelasjon på `audit_events`, `tool_executions`, `policy_decisions`, `cost_events`; ALS-bærer (`withCorrelation`); flagg `JARVIS_CORRELATION_V2` (AV = uendret atferd).
3. Første produsent av `TaskCompleted`/`CorrectionReceived` via `appendEventV2` i forretningstransaksjonen; første konsument (CI1b/DX3) via `consumeEvents` med en planlegger som trapper ned på `attempts`/`blocked_at`.
4. Tidsavbrudd på tilkoblingen, overvåking av eldste åpne transaksjon, og en policy-gate foran `skipBlockedEvent`.

## 11. Forslag (ikke utført her; til lead/eier)

- **D-forslag:** (1) Core eier hendelsestransporten (`core.event-transport`), DX1 bygger den; (2) sporings-ID = W3C Trace Context-FORMAT fra `node:crypto`, ingen SDK; (3) ÉN lagring: `events` utvides additivt, ingen kopi og ingen ny meldingsmotor; (4) levering = pull med per-konsument-markør og xmin-horisont, `tx_id` stemples av en utløser,
  ingen LISTEN/NOTIFY; (5) en konsument blokkeres på en feilende hendelse og kan kun gå videre via en eksplisitt, auditert skip; (6) en full restore (`pg_dump -Fc` -> `pg_restore`) BEVARER `tx_id` og markører ordrett: radene MÅ normaliseres først (før produsentene startes), og markørene settes om (oppskrift 1 nullstill og gjenta er standard; oppskrift 2 «rebase» kun når alle produsenter er stoppet), se §6;
  levering feiler lukket (`xid_horizon_regression`) til det er gjort.
- **Q-forslag:** (1) retensjonsvinduer pr klasse (E2 #6); (2) `task_family`-taksonomi (E2 #7); (3) verktøy for restore/rebase av markører, med binding av markør og rader til klyngeidentitet (`pg_control_system().system_identifier`); (4) skal `events` få minneområde-RLS; (5) nedtrappingspolicy for blokkerte konsumenter og hvem som får skippe;
  (6) BEFORE UPDATE-vern på `event_consumer_cursors` (monoton markør, flytt kun via en GUC som bare utboksen setter) når DX1b kobler til (I1); (7) digest-versjon for `content_digest` før kanoniseringen noen gang endres (I5); (8) horisonten som initplan i leveringsspørringen hvis en tom poll blir for dyr (I3); (9) en policy-gate (og kontroll av at aktør-personen finnes) foran `skipBlockedEvent` (I2).
- **Ledger-forslag** (status etter bygg, alle `NOT VERIFIED`): H6-DX01..DX03, DX05..DX09, H6-CI27, H6-CI28 (typedelen), E1 #5, E1 #6, E2 #3, E2 #5: kontrakten og utboksen er bygd og testet (BUILT_UNWIRED); stempling og kobling gjenstår (DX1b).

## 12. Eierhandlinger (NAS) og NOT VERIFIED

Ingenting må gjøres nå (alt er dormant). Før DX1b kobles til: (1) migrer en KOPI av NAS-databasen og kjør `pg_dump -Fc`/`pg_restore` mot en tom klynge, og øv radnormaliseringen og markør-oppskriften i §6 (der er også stoppet-produsent-forutsetningen for oppskrift 2); (2) beslutt retensjonsvinduer (E2 #6); (3) godkjenn D-/Q-forslagene over.
**NOT VERIFIED:** ingen kjøring mot NAS-databasen eller live; ingen restore av en ekte (NAS-)backup (kun to testklynger, den ene med løftet xid-teller); ingen faktisk xid8-epoke/wraparound (alle kolonner og uttrykk er xid8, men `pg_resetwal` er ikke prøvd); ingen last utover 300 000 rader (migrasjon, reviewer) og 10 000 (levering);
ingen drift med flere noder eller replikasjon; hastighetstall er fra en delt sandkasse; hemmelighetsskannerens leverandørformater er `unverified` (SEC2); `apps/api/test` er ikke kjørt som en helhet av denne pakken.
