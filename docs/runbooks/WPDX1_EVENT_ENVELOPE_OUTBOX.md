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
Ingen data i `events` er endret, ingenting slettes, og det finnes ingen retensjon eller opprydding her (egen eierbeslutning). Migrasjonsfilen er ASCII (WIN1252-sikker).

## 4. Skriving: `appendEventV2(poolOrClient, input, options)`

- **Pool = egen tenant-transaksjon; klient = KALLERENS transaksjon** (transaksjonell utboks: hendelsen committer eller ruller tilbake sammen med forretningsskrivingen). En klient MÅ ha tenant-kontekst: uten den feiler skrivingen LUKKET (`DB_DATA.RLS_DENY`),
  en kontekst for en annen tenant er `SECURITY.CROSS_TENANT_ESCAPE`. Forhåndssjekken er diagnose; RLS (WITH CHECK) er bakstopperen (testet ved å lure forhåndssjekken).
- **Validering FØR databasen** (`parseEventEnvelopeV2`): struktur, registrert type, skjemaversjon, 8 KB, typet nyttelast, lagringsbar tekst. En forventet feil når aldri databasen og forgifter ikke kallerens transaksjon.
- **Nyttelastvakt (port `PayloadGuard`).** Standard er SEC2s strukturerte skanner (`scanStructuredForSecrets`) over ID-lignende felt og hele nyttelasten (nøkler og verdier). Et funn AVVISER hendelsen (`SECURITY.EXFILTRATION_ATTEMPT`), aldri redigering;
  en vakt som kaster avviser også (`WORKER_INFRA.STATE_UNKNOWN`, lukket). Feil og revisjon bærer kun funntyper, aldri verdier. Kjente grenser arves fra skanneren (§9).
- **Idempotent på `(tenant_id, dedupe_key)`:** samme nøkkel og samme digest gir `duplicate` med den første radens `event_id`; ANNET innhold gir en eksplisitt `conflict` (`DB_DATA.DUPLICATE_DATA`), aldri et stille duplikat. En eksisterende v1-rad med samme
  nøkkel (`existing_row_is_v1`) og samme `event_id` med annen nøkkel (`event_id_taken`) er også konflikter. Konflikter og avvisninger revideres (`event.dedupe_conflict`, `event.append_rejected`) uten nyttelast, bak et savepoint så kallerens transaksjon ikke velter.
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

## 6. Restore-fare (funn): logisk gjenoppretting nullstiller xid-tellerne

Backupen er logisk (`pg_dump`/`pg_restore`). En ny klynge starter xid-telleren lavt, så en `tx_id` eller `last_tx` fra den gamle klyngen er «fra fremtiden» (≥ `pg_snapshot_xmax`): en slik markør ville stått stille for evig (ingen rad er «større»), eller levert i feil rekkefølge.
Derfor:

1. **Radene normaliseres av utløseren.** Ved en vanlig `pg_restore` utløser `COPY` BEFORE INSERT-utløseren, så restaurerte rader får restore-transaksjonens xid og beholder `seq` (alle rader fra samme `COPY` deler `tx_id` og leveres i `seq`-rekkefølge). Bevist med ekte `pg_dump`/`pg_restore` i `dx1-migration-250.test.ts`.
2. **Markørene normaliseres IKKE.** `event_consumer_cursors.last_tx` kommer ordrett fra den gamle klyngen. `consumeEvents` og `skipBlockedEvent` feiler derfor LUKKET med `xid_horizon_regression` (`DB_DATA.CORRUPT_DATA`) når `last_tx ≥ xmax` eller en synlig rad har `tx_id ≥ xmax`
   (en rad som er synlig for et snapshot kan aldri ha en xid ≥ xmax i en frisk klynge). Ingenting leveres og ingenting endres.
3. **Oppskrift etter en restore** (som superbruker, utenfor appen; test: `dx1-outbox-consume.test.ts`, restore-fare):
   - Enklest: sett markøren om og la konsumenten gjenta (handlere er idempotente): `UPDATE event_consumer_cursors SET last_tx = '0'::xid8, last_seq = 0, blocked_event_id = NULL, attempts = 0, blocked_at = NULL, last_error_class = NULL WHERE tenant_id = '<tenant>' AND consumer_id = '<konsument>';`
   - Uten gjentakelse: sett markøren til posisjonen til konsumentens siste leverte hendelse i den NYE nummereringen: `UPDATE event_consumer_cursors c SET last_tx = e.tx_id, last_seq = e.seq FROM events e WHERE e.event_id = '<siste leverte event_id>' AND e.tenant_id = c.tenant_id AND c.tenant_id = '<tenant>' AND c.consumer_id = '<konsument>';`
   - Hvis gjenopprettingen ble kjørt med `--disable-triggers` (radene beholder gamle `tx_id`): normaliser radene først, i én transaksjon som superbruker: `ALTER TABLE events DISABLE TRIGGER events_append_only; UPDATE events SET tx_id = pg_current_xact_id() WHERE tx_id >= pg_snapshot_xmax(pg_current_snapshot()); ALTER TABLE events ENABLE TRIGGER events_append_only;` (testet i `dx1-outbox-consume.test.ts`).
4. **Gjenstående risiko:** hvis ingen konsument kjører før den nye klyngens xid-teller har passert en gammel `last_tx`, ser markøren gyldig ut igjen og hendelser i mellomrommet kan hoppes over. Kjør derfor alltid markør-oppskriften som del av enhver restore (eierhandling, §12), og kjør en konsument rett etter restore.

## 7. Sikkerhetsflater (til reviewer)

| Flate | Hvor | Hva som vokter den |
| --- | --- | --- |
| Tenant-isolasjon ved skriving | `event-outbox.ts`: `assertTenantContext`, `insertAndResolve` | forhåndssjekk + RLS WITH CHECK (`rls_denied` ved 42501); testet i klient- og pool-modus |
| Tenant-isolasjon ved levering | `event-outbox.ts`: `inOutboxTransaction` (setter `jarvis.tenant_id`), `consumeStep` | RLS på `events` og `event_consumer_cursors`; markører kan ikke leses/skrives på tvers (testet A/B) |
| Hemmeligheter i nyttelast | `event-outbox.ts`: `secretScanPayloadGuard`, `guardSubject` | SEC2-skanner, avvis ved funn, lukket ved feil; sink-baseline `events` = verified |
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

Resultat (sandkassen, 2026-12-01): 197 rene kontrakttester og 94 DB-tester (migrasjon 22, skriving 29, levering 38, v1-paritet 5) er grønne; hele `packages/contracts/test` (1088 tester) og hele `modules/core/test` (91 filer, 1924 tester) er grønne på det flettede treet. Mutasjonstesting er kjørt i en KOPI av worktreen (aldri i repoet) med et driverskript som erstatter eksakte tekststykker og kjører testgruppen:
**100 mutanter, 99 drept, 1 overlevende.** Områdene: trace/span-format og avvisningsgrenser, `traceparent`, `childSpan`, legacy-mapping, v1<->v2, envelope-valideringer, registerets én-eier-regel, JSON-grenser, dedupe/conflict, hemmelighetsvakt, xmin-horisonten (inkl. den klassiske
ren-seq-markøren uten horisont, og rekkefølge etter seq i stedet for `(tx_id, seq)`), markør-atomisitet (markør committet FØR handleren, handler uten savepoint, handler uten await), rad-lås (ingen lås; lås uten `SKIP LOCKED`), gift/skip (auto-hopp, forsøk som ikke økes, skip uten aktør-tenant, uten
hendelsesbinding, uten audit, med «system» som aktør), feilklasse, restore-vakten, uleselige rader, RLS/tenant, migrasjonen (CHECK uten `COALESCE`, utløser som ikke stempler, `seq` uten unik indeks, `GRANT DELETE`, `FORCE RLS` borte, `BY DEFAULT`) og v1-paritet. **Overlevende: K26**
(`ADVANCE_CURSOR_SQL` uten monotoniklausulen `(last_tx, last_seq) < ny posisjon`) er EKVIVALENT: leveringsspørringen gir kun rader STRENGT etter markøren mens raden er låst, så ingen vei kan regressere markøren (klausulen er et siste sikkerhetsnett i selve setningen). Tre mutanter var først testhull og er
lukket med nye tester (E08: nodegrensen var ikke testet eksakt; K33: «system» som skip-aktør; K11: skip bundet til både blokkert og neste hendelse, testet med en manipulert markør). Testene mot restore-oppskriftene (§6) og mot xmin-horisonten kjører mot ekte Postgres.

## 9. Kjente begrensninger

- **Forsinket levering ved langvarig åpen transaksjon** (§5). Aldri tap.
- **Restore** krever en markør-oppskrift (§6); den er ikke automatisert (kandidat til et verktøy, Q-forslag).
- **Hemmelighetsskanneren er en heuristikk (SEC2):** tall skannes ikke (et kortnummer lagret som JSON-tall slipper gjennom; 13-sifrede epoch-ms-tall ville ellers gitt ca. 11 % falske treff), frittstående hex/base64 uten nøkkelord flagges aldri, og Luhn-regelen kan treffe en 13-sifret TEKST som er et tidsstempel.
  Typede v2-nyttelaster har ingen fritekst, så risikoen gjelder legacy- og external-typene.
- **Ingen RLS på minneområde (`memory_space_id`) på `events`:** kolonnen er en etikett (tenant-RLS gjelder). Rom-RLS på hendelser er en egen beslutning (Q-forslag).
- **Rader slettes aldri:** ingen retensjon eller opprydding (E2 #6). `events` er append-only; v2-kolonnene bærer `actor_ref` (peker til en person) og er oppført i behandlingsoversikten (`docs/security/PROCESSING_INVENTORY.md`).
- **Tilgangen til markørtabellen:** runtime-rollen kan UPDATE-e en markør (kreves for å flytte den) og dermed også hoppe over hendelser uten audit ved å skrive direkte; det er samme tillitsnivå som resten av tenant-koden. `skipBlockedEvent` er den revisjonssporede veien; en superbruker kan alltid overstyre (`OVERRIDING SYSTEM VALUE`, `session_replication_role`).
- **Handler-tidsavbrudd håndheves ikke her:** en hengende handler holder markørlåsen (andre får `busy`). Tilkoblingens `statement_timeout`/`idle_in_transaction_session_timeout` settes ved kobling i DX1b.
- **Hastighet:** se §5; ikke dimensjonert for høy rate (en personlig assistent har lav hendelsesrate).
- **Ingen CI0-konformitet ennå:** `CI_EVENT_CATALOG` (CI0) er ikke flettet; konformitetstesten for `TaskCompleted`/`CorrectionReceived` er DEFERRED (`it.todo` i `dx1-event-types-repo.test.ts`); den som flettes sist legger den til.
- **To pinnede tellere endres av enhver pakke som legger til en tabell** (flettekonflikt-hotspot): `mc8a-schema-classes-static.test.ts` (sammendragslinjen) og `program-index-fix1-sql.test.ts` (182 -> 183).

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
  ingen LISTEN/NOTIFY; (5) en konsument blokkeres på en feilende hendelse og kan kun gå videre via en eksplisitt, auditert skip; (6) restore krever markør-oppskrift (§6).
- **Q-forslag:** (1) retensjonsvinduer pr klasse (E2 #6); (2) `task_family`-taksonomi (E2 #7); (3) verktøy for restore/rebase av markører; (4) skal `events` få minneområde-RLS; (5) nedtrappingspolicy for blokkerte konsumenter og hvem som får skippe.
- **Ledger-forslag** (status etter bygg, alle `NOT VERIFIED`): H6-DX01..DX03, DX05..DX09, H6-CI27, H6-CI28 (typedelen), E1 #5, E1 #6, E2 #3, E2 #5: kontrakten og utboksen er bygd og testet (BUILT_UNWIRED); stempling og kobling gjenstår (DX1b).

## 12. Eierhandlinger (NAS) og NOT VERIFIED

Ingenting må gjøres nå (alt er dormant). Før DX1b kobles til: (1) migrer en KOPI av NAS-databasen og kjør `pg_dump`/`pg_restore` mot en tom klynge, og øv markør-oppskriften i §6; (2) beslutt retensjonsvinduer (E2 #6); (3) godkjenn D-/Q-forslagene over.
**NOT VERIFIED:** ingen kjøring mot NAS-databasen eller live; ingen restore av en ekte backup (kun en testdatabase); ingen last utover 10 000 rader; ingen drift med flere noder; hastighetstall er fra en delt sandkasse; hemmelighetsskannerens leverandørformater er `unverified` (SEC2).
