# WP-EX0b: ekspertregisteret `modules/expert-registry` (HF4 EX-0, migrasjon 190)

**Status: `DORMANT` (bak flagget `JARVIS_EXPERTISE`, AV som standard) og `NOT VERIFIED` mot ekte data, NAS, ekte signeringsenhet og signert konstitusjon. INGENTING er `VERIFIED`.** Del a (skjema, registrering, lesing, verifisering, eksport, sletting, eier-CLI) og del b (eval-evidens, publisering, ferskhet, tilbakekalling, bruksregister, rutevalg i tørrkjøring, CLI del b) er bygget og testet hermetisk. Publisering i drift er i tillegg blokkert (`BLOCKED_EXTERNAL`) til eieren har signert konstitusjonen (`EV0_CONSTITUTION_SIGNING.md`), publisert en authority-policy og har en signeringsenhet.
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: registeret er `JARVIS_CANONICAL` (Jarvis eier domenemodellen, D-64), ingen ny leverandør, SaaS eller rammeverk. Biblioteket `@jarvis/expertise` brukes kun gjennom adapterfilen `modules/expert-registry/src/expertise-adapter.ts`.

## 1. Hva er bygget, og hva er ikke bygget

| Kapabilitet | Status | Bevis (test) |
|---|---|---|
| Migrasjon 190: åtte tabeller, RLS på tenant og minnerom, hash-kjedet overgangslogg, triggere (også frosne projeksjoner etter registrering), `expert_version_transitions_verify` | `BUILT` (hermetisk testet) | `modules/expert-registry/test/db-backstop.test.ts`, `org-isolation.test.ts`; `pnpm check:schema-classes` |
| Registrering (`registerVersion`): strukturgrenser først, hemmelighetsvakt, egen kompilering, `version_id` regnet to ganger, projeksjoner, idempotens, revisjon, alltid som KANDIDAT | `BUILT` | `registry-flow.test.ts`, `unit.test.ts`, `space-identity.test.ts`, `input-limits.test.ts` |
| Lesing: status, liste, `show`, `verify`, tenant-forfiltrert katalog, rettighetsfiltrert eksport | `BUILT` | `registry-flow.test.ts`, `reader-fake.test.ts` |
| Eval-evidens (`registerEvalDossier`): lukket innsending, innholdshash per oppgave, egen suite-kjede, `user:`-refer mot medlemskap, modellkatalog, lagret portutfall (nyeste teller) | `BUILT`, `DORMANT` | `evals.test.ts`; flyten `ex.registry.publish` |
| Publisering (`preparePublication`, `publishVersion`): fast rekkefølge (i)-(vii), signert MC-7 v2-godkjenning for ALLE (også eieren), én transaksjon | `BUILT`, `DORMANT` | `publish.test.ts`; `apps/api/test/wpex0b-expert-registry-publish-flow.test.ts` |
| Ferskhetskontroll (eierregistrert), tilbakekalling, revisjonsankre | `BUILT`, `DORMANT` | `lifecycle.test.ts`; publiseringsflyten |
| Bruksregisteret (`recordUsageEvent`) | `BUILT_UNWIRED` (ingen kaller før EX1) | `lifecycle.test.ts` |
| Rutevalg i TØRRKJØRING (`route`): kun id-er og avslagskoder, aldri pakketekst | `BUILT`, `DORMANT` | publiseringsflyten (`ex.registry.route_recall`), `registry-flow.test.ts` |
| Scope-oppslag (`PgScopeResolver`): selskap og privat person | `PARTIAL` | `org-isolation.test.ts`; virksomhetsenhet (BU) har ingen medlemskapskilde: `DEFERRED` |
| Eier-CLI (12 kommandoer), prosessinngang, porter og NAS-skript | `BUILT`, `DORMANT` | `wpex0b-expert-registry-{cli,flow,publish-flow,wiring}.test.ts`, `ops/nas/test/wpex0b-expert-registry.test.mjs` |
| Sletting (erasure) av alle åtte tabeller | `BUILT` | flyten `ex.registry.erasure` med ekte `ErasureService` |
| Importgrafvakt og tripwires | `BUILT` | `modules/expert-registry/test/importgraph.test.ts` |
| HTTP-ruter, kontrollsenter-UI, modellverktøy, jobber, systemprompt, router og retrieval (EX1) | `NOT_BUILT` (utenfor omfang) | `importgraph.test.ts`: `server.ts`, `main.ts` og `worker-main.ts` nevner ikke registeret |
| Produsent av `ExpertVersionRecalled`, konsekvensanalyse utover planen, cache-invalidering (EX8); ferskhetsmonitor (EX7); Eval Lab (EX5); ingest, sverm og `expert_jobs` (EX3/EX4) | `NOT_BUILT` | - |
| Distribusjon på tvers av tenanter av `global`/`empire`-pakker og tilgang til `restricted`-pakker | `NOT_BUILT` (krever MCE1/MCE2 og egen beslutning) | - |

Flytene (navn i testsuitene): `ex.registry.import_verify`, `.org_isolation`, `.flag_off`, `.export_rights`, `.reverify`, `.db_backstop`, `.erasure`, `.process` (ekte barneprosess mot ekte Postgres), `.publish`, `.publish_denied`, `.publish_professional`, `.route_recall` og `.publish_backstop`.

## 2. Kobling: hva er koblet, hva er ikke

- **Eneste inngang:** `ops/nas/expert-registry.sh` kjører `migrate`-tjenesten (`docker compose run --rm --no-deps migrate node --experimental-transform-types apps/api/src/expert-registry-main.ts ...`). Den leser flagget og eierens identitet, kobler til som RUNTIME-rolle (aldri admin; en superbruker eller BYPASSRLS-rolle nektes med `runtime_db_role_unsafe`), bygger portene (`apps/api/src/expert-registry-wiring.ts`) og kaller `runExpertRegistryCli` (`apps/api/src/expert-registry-cli.ts`). Samme mønster som `org-admin`, `device-trust` og `authority-policy` (D-131): en eksplisitt eier-handling på eierens egen maskin, ikke via ToolGateway.
- **Portene bak publisering** (ingen egen signaturkode og ingen egen policy):
  - konstitusjonen verifiseres FERSKT i hvert kall med samme filer og pinning som oppstartssjekken (`config/evolution/`, `JARVIS_CONSTITUTION_PUBKEY_SHA256`, `JARVIS_CONSTITUTION_MIN_VERSION`);
  - autoriteten er MC-7s egne deler (`AuthorityV2Gate.verifyApproval` + `consumeApproval` i `enforce`, samme Postgres-porter som api), uavhengig av `JARVIS_MC_AUTHORITY_V2`; `evaluate()` brukes ikke, så kravet er ubetinget også for eieren. Tenanten må ha en PUBLISERT authority-policy, og en policy som nekter klasse D nekter publisering;
  - modellfeltene i dossieret slås opp i modellkatalogen. `JARVIS_MODEL_CATALOG` videresendes IKKE til `migrate`-tjenesten (invarianten «migrate får ingen modellnøkler/-konfigurasjon» er bevart), så i drift brukes kodestandardens katalog (`PARTIAL`; se §9).
- **IKKE koblet:** api (`server.ts`, `main.ts`), worker (`worker-main.ts`), modellverktøy, ruter og jobber er uendret og nevner ikke registeret (vakten i `importgraph.test.ts`). Med flagget AV er api og worker byte-like `main`. Importgrafen lar kun eier-CLI-en importere skrive-flaten (`ALLOWED_WRITER_IMPORTERS`).
- **Flagget `JARVIS_EXPERTISE`** (kun `migrate`-tjenestens miljø; `infra/local/service-env.mjs`, `docker-compose.yml`, `.env.example`): nøyaktig `true` = på; usatt, tom eller `false` = av; alt annet (`TRUE`, `1`, `yes`, `true ` med mellomrom) er ugyldig og nektes med exit 2. AV: ALLE skrivende kommandoer (`import`, `export`, `eval-register`, `request-publish`, `publish`, `record-check`, `recall`) nektes HELT (også som dry-run) med `expertise_disabled` og null databasetilgang; lesekommandoene (også `route`) virker og sier at flagget er av. `recall` er altså også avslått når flagget er av: vil eieren trekke tilbake en versjon, slås flagget på mens kommandoen kjøres.

## 3. Kommandoer, klasser og exit-koder

Alle kommandoer tar `--tenant <id>`. `import`, `export`, `eval-register`, `publish`, `record-check` og `recall` er en DRY-RUN uten `--confirm <tenant-id>` (nøyaktig tenant-id-en). På NAS brukes `--stdin`, `--approval-stdin` og `--stdout` (ingen volummontering er satt opp).

| Kommando | Virkning | Klasse (D-41: styrer HVORDAN, ikke OM) |
|---|---|---|
| `status` | flagget, om migrasjon 190 er kjørt, tellere; skriver aldri | A (lesing) |
| `list`, `show --version <exv1_...>`, `verify [--expert <id>]` | eksperter og versjoner, én re-verifisert versjon (aldri pakketeksten), full verifisering | A (lesing) |
| `route --risk-class low\|medium\|high --domain <d>... [--jurisdiction <j>]... [--person <id>] [--output-scope <scope>]` | hva ruteren ville valgt (standard person = eieren, standard output-scope = `private`); høy risiko krever jurisdiksjon | A (lesing) |
| `import (--file <sti> \| --stdin) [--quarantine <kilde-id>=<sti>]...` | registrerer et utkast som KANDIDAT (publiserer aldri) | B |
| `export --version <exv1_...> (--out <sti> \| --stdout) [--audience <scope>]` | rettighetsfiltrert utlevering; en bekreftet eksport skriver en revisjonsrad | B (utlevering) |
| `eval-register --version <exv1_...> (--file <sti> \| --stdin)` | registrerer `{ dossier, task_content }` og portens utfall (også når porten sier nei) | B |
| `request-publish --version <exv1_...> (--out <sti> \| --stdout)` | kjører kontrollene (i)-(v) og skriver det enheten skal signere; skriver ingenting i registeret og gir ingen rettighet | B (forberedelse) |
| `publish --version <exv1_...> (--approval-file <sti> \| --approval-stdin)` | uten `--confirm`: (i)-(v), godkjenningen kontrolleres og forbrukes IKKE; med `--confirm`: publiserer | **D** (signert v2-godkjenning) |
| `record-check --version <exv1_...> --outcome verified\|failed\|source_changed` | eierregistrert ferskhetskontroll | B |
| `recall --version <exv1_...> --reason <årsak>` | ENDELIG tilbakekalling (stramming, ingen signatur). Årsaker: `security_incident`, `factual_defect`, `rights_breach`, `scope_contamination`, `invalid_anchor`, `poisoned_source` | B (innstramming) |

Exit: 0 = ok/dry-run; 2 = feil bruk, ugyldig input eller flagg, feil bekreftelse (ingenting gjort); 3 = avvist av reglene eller databasen (inkludert flagget AV for skrivende kommandoer og migrasjon 190 ikke kjørt). Utskrift går gjennom `terminalSafe`; pakketekst, claim-tekst, dossierinnhold og funn av hemmeligheter gjengis aldri (heller ikke i feil og revisjon). I `--stdout`-modus er stdout KUN JSON-en.

Innlesing: `--file`, `--stdin`, `--quarantine` og godkjenningen leses AVGRENSET (utkast og karantene 4 194 304 byte, eval-dossier 4 194 304 byte, godkjenning 65 536 byte), en fil MÅ være vanlig, og teksten dekodes STRENGT som UTF-8. En ugyldig bytefølge gir exit 2 med en lukket kode, aldri et stille erstatningstegn.

### 3.1 Publisering: rekkefølgen er fast og fail-closed

Det finnes ÉN kodevei (`publishVersion`); ingen rute, ingen jobb og ingen modellverktøy har en vei dit. Hvert nekt har egen lukket kode og en revisjonsrad (`expertise.publish_denied`, med `version_id` når den har det faste mønsteret).

| Ledd | Kontroll | Koder |
|---|---|---|
| (i) | konstitusjonen verifiseres FERSKT i dette kallet | `constitution_not_verified` (årsaken går kun til loggen) |
| (ii) | lagret tekst lastes og verifiseres på nytt; ikke tilbakekalt, ikke allerede publisert | `version_unknown`, `integrity_failed`, `version_recalled`, `already_published`; samme godkjenning en gang til gir `authority_denied:nonce_already_used` |
| (iii) | `evaluatePublication` for pakkens eget scope (målscopet kan ikke være noe annet) | `target_scope_mismatch`, `publication_rejected:<regel>` |
| (iv) | NYESTE eval-dossier, medlemskap og modellkatalog på nytt, suite-kjeden og nå-tid | `dossier_missing`, `eval_gate_failed:<kode>`, `ref_unresolvable`, `model_unregistered`, `suite_chain_*` |
| (v) | fagpersonregelen for høy risiko i jus, skatt og medisin | `domain_unclassified`, `professional_review_required:initial\|newest` |
| (vi) | porten verifiserer og FORBRUKER v2-godkjenningen; verktøy `expertise`, handling `publish_version`, klasse D, parametrene nedenfor | `authority_denied:<kode>` (blant annet `parameters_mismatch`, `tenant_mismatch`, `unknown_device`, `invalid_signature`, `nonce_already_used`, `authority_policy_missing`, `authority_policy_denies`), `approval_nonce_unsupported` |
| (vii) | `published`-overgangen med hele beviset, suite-kjeden og revisjonen (`expertise.version_published`) i ÉN transaksjon under ekspertlåsen | `chain_broken`, `concurrent_write:*`, `already_published`, `version_recalled` |

- Godkjenningen er bundet (`request_digest`) til: tenant, ekspert, versjon, målscope, dossier-avtrykk, konstitusjonens versjon og avtrykk, policyversjonen og personen (den konfigurerte eieren). Ingen pengebinding og `pc1 = false`.
- Feiler (vii) etter at (vi) har forbrukt godkjenningen, er godkjenningen BRENT: en `expertise.approval_burned`-rad skrives, og en ny må signeres.
- Leddet (v): domenefamilien kommer fra en LUKKET katalog i koden (`professional.ts`), aldri fra pakken. Ved `high` risiko krever jus, skatt og medisin en godkjent, uavhengig `initial`-gjennomgang av en `professional:<pseudonym>` OG at den nyeste gjennomgangen i aldersvinduet også er av en fagperson. Et `high`-domene utenfor katalogen avvises.
- Publisering setter IKKE `last_verified_at`. Høy risiko brukes av ruteren først etter `record-check --outcome verified`.

Flyten for eieren:

1. `eval-register` (dry-run, så `--confirm`): dossieret må bestå porten.
2. `request-publish --stdout > foresporsel.json`: inneholder `contract_version`, hashene, `policy_version`, `max_ttl_ms`, `distinct_device_required` og parametrene. Dette er ingen godkjenning.
3. En registrert enhet legger til egen person og enhet, utstedt/utløp og engangs-ID (8-128 tegn av `A-Za-z0-9._:-`) og signerer v2-nyttelasten (`approvalV2SigningBytes` i `packages/contracts/src/approval-v2.ts`). Klient-UI for dette finnes ikke (`PARTIAL`).
4. `publish --approval-file <sti> --confirm <tenant>` (på NAS: `--approval-stdin < godkjenning.json`).

### 3.2 Ferskhet, tilbakekalling, bruk og rutevalg

- **Ferskhet** (`record-check`): legger en `freshness_checked`-overgang. `verified` setter ny dato; `failed` nullstiller datoen og slår `monitor_failed` på; `source_changed` beholder datoen og flagger kilden. Versjonen verifiseres fullt først, og en tilbakekalt versjon kan ikke bekreftes. Ingen monitor kjører (`NOT_BUILT`, EX7): datoen blir aldri ny av seg selv.
- **Tilbakekalling** (`recall`): endelig; krever verken integritet eller signatur (stramming må virke også på en skadet versjon), er idempotent og registrerer en konsekvensplan (antall berørte og oppgaver til gjennomgang, ut fra bruksregisteret). Plan-avtrykket lagres; ingen oppgaver opprettes og ingen cacher ryddes (`NOT_BUILT`, EX8).
- **Ankere:** publisering, ferskhet og tilbakekalling skriver i samme transaksjon en revisjonsrad i append-only `audit_events` med `seq`, `entry_hash` og kjedens første avtrykk. Et tilbakekallingsanker gjør versjonen tilbakekalt FOR ALLTID, også om radene fjernes og samme innhold registreres på nytt; et avvik mellom anker og kjede gir `chain_broken:checkpoint` og eksperten utelates.
- **Katalog og rutevalg** (`route`): katalogen har ÉN oppføring per ekspert, den NYESTE publiserte versjonen (høyeste `seq`). Ingen reserve: er den tilbakekalt, avvises eksperten og en eldre versjon brukes aldri i stedet. En ekspert som ikke kan verifiseres utelates og vises som `utelatt fra katalogen`.
- **Bruk** (`recordUsageEvent`, ingen CLI-kommando): append-only hendelse (krever `audit_ref`) som konsekvensanalysen bruker; EX1 skal kalle den.

## 4. Tabeller og låser (migrasjon 190)

Åtte tabeller, alle `ORG_OWNED` med FORCE RLS på `jarvis.tenant_id` og en RESTRICTIVE minnerom-policy (`private` ligger i `personal`, alt annet i `business`, andre rom avvises): `experts`, `expert_versions`, `expert_claims`, `expert_sources`, `expert_evals`, `expert_recall_events`, `expert_usage_events` og `expert_version_transitions`. Hver rad merkes med tenant, minnerom, aktør-ref (pseudonym `user:`/`service:`), kilde og `task_id`/`session_id`. `jarvis_app` har SELECT, INSERT og DELETE (aldri UPDATE; DELETE kun i en slettetransaksjon, `jarvis.erasure_in_progress = 'true'`). Del b har ingen ny migrasjon.

- Tilstanden til en versjon er aldri en kolonne: den utledes av overgangsloggen `expert_version_transitions` (`registered`, `published`, `recalled`, `freshness_checked`), hash-kjedet per (tenant, ekspert). Denne loggen er kunnskapens endringsregister; tenantdata skrives ikke til den globale `evolution_change_ledger`.
- `version_id` regnes på nytt av databasen (innholdshash over pakkens kanoniske JSON) og er unik per tenant, ikke på tvers av tenanter. En pakke med scope `global` godtas per tenant: den er en rad i tenanten som registrerte den og er kun synlig der. Scope `empire`, en kilde med `share_ref` og en scope-art registeret ikke kjenner avvises lukket i koden (`scope_unresolvable`). Scope `restricted` lagres ugjennomsiktig og gir aldri tilgangsreferanser.
- `expert_evals` har to radslag (`row_kind`): `dossier` (konvolutten med avtrykk og portutfall) og `suite_accepted` (registerets egen suite-kjede, skrevet KUN av publiseringstransaksjonen).
- Publiseringssperren i databasen (en `published`-rad krever et godkjent eval-dossier og en forbrukt v2-godkjenning i `approvals` med samme engangs-ID, avtrykk, enhet og policyversjon, verktøy `expertise` og handling `publish_version`) er en KONSISTENSSPERRE, ikke signaturverifisering: signatur, utløp og konstitusjon kontrolleres av portene i koden.
- Lesestien for `show`, `verify`, katalog og eksport validerer HVER rad på nytt før den returneres: en rad fra feil tenant fjernes, telles og gir en revisjonsrad; pakketeksten parses på nytt og `versionIdOf(canonical_json)` må stemme. `list` er kun en oversikt over sammendragsradene: den filtrerer på tenant (en fremmed rad fjernes og telles), men verifiserer verken kjeden eller pakketeksten.
- Projeksjonsradene (claims og kilder) sammenlignes med pakketeksten på tenant, ekspert, minnerom og innholdskolonnene; en rad som navngir en annen ekspert enn versjonen gir `projection_mismatch` (`integrity_failed`). Proveniens-kolonnene på radene (aktør, kilde, oppgave, sesjon og opprettelsestid) kontrolleres IKKE av leseren: den autoritative kopien ligger i den hash-bundne `registered`-overgangen.
- Identiteten gjelder på tvers av de to minnerommene: en ekspert-id som allerede finnes i det ANDRE rommet enn pakkens eget gir `expert_identity_mismatch` (detalj `space`), med samme lukkede svar i dry-run og ved ekte registrering, og ingenting skrives. Eksperten slås opp i en egen, liten lesetransaksjon (begge rom) FØR skrivetransaksjonen og FØR dry-run-grenen; selve skrivetransaksjonen er smal (kun pakkens eget rom), slik at RLS-konteksten er skrivegrensen. Primærnøkkelen på `experts` er siste skanse for en registrering i det andre rommet mellom oppslaget og skrivingen: den gir samme kode (aldri `concurrent_write`).
- Strukturgrenser kontrolleres FØRST, før hemmelighetsskanning og kompilering, iterativt og med avbrudd ved første brudd (kostnaden avhenger ikke av hvor stort utkastet er): høyst 5000 claims og 2000 kilder (tallene i CHECK-en `expert_versions_counts_ck`; en test leser dem fra migrasjonsteksten og feiler ved avvik), høyst 5000 elementer i en liste, dybde høyst 64 og høyst 500 000 verdier i alt. Brudd gir `pack_too_large` med detalj `claims`, `sources`, `array`, `nodes` eller `depth`. Kompilering koster i størrelsesorden ti mikrosekunder per strengnode (målt); den største realistiske pakken som ble målt (5000 minimale claims) har om lag 90 000 verdier, godt under taket. Taket på 500 000 verdier er likevel en ny og bevisst grense, ikke en garanti om at alt som var gyldig før grensene kom fortsatt godtas: en kunstig tett eller duplikatrik pakke (tall teller som verdier og koster bare to byte hver i kanonisk tekst, og en `stringSet` med mange dubletter slås sammen i kanonisk form) kan ha flere verdier enn taket mens den kanoniske teksten er under byte-grensen, og avvises da lukket som `pack_too_large` med detalj `nodes`. Taket er beholdt fordi kompileringen av et utkast på taket er målt til høyst om lag seks sekunder, og en slik pakke er ikke realistisk. Et utkast som ikke lar seg lese gir `invalid_input` med detalj `scan_failed`, og en pakke som ikke lar seg kanonisere (for eksempel en tekst med en enslig surrogat) gir `compile_rejected` med detalj `canonical`: lukkede avvisninger, aldri en lagringsfeil og aldri en kastet feil. Som driverfeil regnes kun SQLSTATE-formede koder og et lukket sett nettverkskoder (`isDriverError`); alt annet er en programmeringsfeil og kastes høylytt. Et eval-dossier går gjennom de samme grensene og lagres som høyst 1 MiB konvolutt.
- En registrert versjon har frosne projeksjoner: en BEFORE INSERT-vakt på `expert_claims` og `expert_sources` nekter en ny rad for en versjon som allerede har en `registered`-overgang (`already_registered`). Registreringen setter projeksjonene inn FØR overgangen i samme transaksjon, så en lovlig registrering rammes ikke; sletting (erasure) er uendret. Vakten tar ekspertlåsen som de andre vaktene (re-entrant), har ingen SECURITY DEFINER og fast `search_path`; alle registerets tretten funksjoner har fast `search_path`, og ingen kan kalles av `PUBLIC` (testet).

## 5. Sikkerhetsflater (for uavhengig review)

- **Vakter som er endret i del a (ingen er svekket):** `PLANNED_EXPERT_TABLES` i `modules/expertise/test/guard-lib.ts` fikk `expert_version_transitions`; `ALLOWED_IMPORTERS` og `ALLOWED_DECLARERS` i `modules/expertise/test/guards-repo.test.ts` er nøyaktig adapterfilen og pakken; A-E3 er lukket for SQL-delene (se `WPEX0AC_EXPERTISE_CORE.md` §8); `POOL_OWNERS` i `modules/core/test/wpg2c-pool-connect-timeout.test.ts` har `apps/api/src/expert-registry-main.ts` (tjeneste `migrate`). To flere klassifiseringer (kun tillegg): `modules/core/test/fixtures/secret-sink-baseline.json` fører skrivingene i `store.ts`, og `modules/owner-controls/test/wpmc4a-revoke-all-structure.test.ts` har `expert_version_transitions` som «ikke en autoritet» (kun en kopi av godkjennerens enhets-ID).
- **Vakter som er endret i del b (ingen er svekket):** sink-baselinen har fått `expert_evals.envelope_json` som `verified` fritekst (skannet rett før innsetting i begge skrivingene) og `expert_recall_events`/`expert_usage_events` som `safe`; `importgraph.test.ts` har fått `apps/api/src/expert-registry-wiring.ts` i leserlisten (kun typer), publiseringsflyten i test-støttelisten og i navne-/tabellunntakene, og den interne importgrafen og den eksporterte flaten (skrive- og lesenavnene) er låst på nytt. Migrate-tjenesten har fått `JARVIS_CONSTITUTION_PUBKEY_SHA256` og `JARVIS_CONSTITUTION_MIN_VERSION` (ikke hemmeligheter); isolasjonstesten (`remediation-2-compose-isolation`) er uendret.
- Importgrafen (`importgraph.test.ts`): kun adapteren importerer `@jarvis/expertise`; `pg` kun som type; ingen omgivelsesautoritet (`process`, `globalThis`, `fetch`, `eval`, `Function`) i pakkens kildekode; SQL-skriving kun i `store.ts`; tool-gateway, policy, core, contracts, expertise og erasure importerer aldri pakken. Vakten er en TRIPWIRE, ikke en sikkerhetsgrense og ikke bevis: den leser dekodede strengverdier, slår sammen bokstavelige biter, analyserer alle filer uten forhåndsfiltrering på tekst, og flagger ikke-bokstavelig lasting (`import()`, `require`, `createRequire`) i all produksjonskode. Den virkelige grensen er rettigheter og RLS.
- Ubetrodd innhold: pakketeksten, eval-dossieret og godkjenningen er data, aldri instruks; karantenerte råkilder kan ikke leses ut igjen (`quarantineRawText`); utskrift er terminalsikker; en utfil opprettes eksklusivt (modus 0600) FØR revisjonsraden skrives.
- **Hemmelighetsvakten har tre lag for utkast med ULIK utgang:** (1) `service.ts` skanner utkastet FØR kompilering, (2) skanner den kanoniske teksten ETTER kompilering, og (3) `store.insertVersion` skanner den kanoniske teksten rett før innsettingen. Lag 1 og 2 gir `secret_in_pack` UTEN detalj, også i dry-run; lag 3 gir `secret_in_pack` med detalj `sink`. Lag 2 er IKKE overflødig for dry-run (som aldri når lag 3): det fanger tekst som først blir sammenhengende etter kompileringen. Eval-dossieret skannes i innsendingen, og konvolutten rett før innsettingen (`secret_shaped`). `insertExpert`, `insertVersion`, `insertTransition` og de øvrige skrivingene skanner i tillegg metadata og idempotensnøkkel (`invalid_input`, `secret_shaped`, ingen spørring kjøres). Funnet (type, sti, verdi) gjengis aldri.

## 6. Sletting (erasure)

Alle åtte tabeller er med i erasure-planen (`modules/erasure/src/plan.ts`, barn før foreldre, hele kjeder): memory_space-sletting, personsletting av private pakker (`experts.owner_person_id`) og tenant-scope. Se `docs/DATA_ERASURE.md` og `docs/security/PROCESSING_INVENTORY.md`. Revisjonsrader (`audit_events`, kun id-er, tellere og avtrykk, også ankrene) er append-only og overlever sletting. Hva personsletting gjør med `actor_ref` på selskapets pakker: se lead-beslutning 1 i §9.1.

## 7. Aktivering og verifikasjon på NAS (eier; `NOT VERIFIED`)

1. Kjør migrasjonene som vanlig (190 er additiv). Migrasjon 190 ble redigert på stedet før den nådde main: en database som har anvendt en tidligere utgave stopper høylytt med `migration_checksum_mismatch:190_expert_registry.sql`; bekreft at `schema_migrations` ikke har en rad for 190 på noen database FØR du kjører. `ops/nas/expert-registry.sh status --tenant tenant-<slug>` skal si at flagget er AV og at migrasjon 190 er kjørt.
2. Vil eieren bruke registeret: legg `JARVIS_EXPERTISE=true` i `.env` på NAS (kun `migrate` leser det; ingen omstart av api eller worker).
3. `import ... --stdin < utkast.json` (dry-run, så `--confirm tenant-<slug>`); `verify` og `list` viser kjede og tilstand.
4. Publisering krever i tillegg: (a) signert konstitusjon og `JARVIS_CONSTITUTION_PUBKEY_SHA256` (og ev. `JARVIS_CONSTITUTION_MIN_VERSION`) i `.env` (`EV0_CONSTITUTION_SIGNING.md`; se §9 om beskyttelseslisten FØR signering); (b) en PUBLISERT authority-policy for tenanten (`ops/nas/authority-policy.sh`, `WPMC7_AUTHORITY_V2.md`); (c) en registrert og betrodd signeringsenhet; (d) eval-dossier som består. Deretter flyten i §3.1.
5. `record-check --outcome verified` når eieren har kontrollert kildene; `route` viser hva ruteren ville valgt.
6. `export ... --stdout --confirm tenant-<slug> > pakke.json` utleverer kun det mottakeren har rett til, og revisjonsfører utleveringen.

Ingenting av dette er kjørt på NAS. Hermetisk testet (embedded Postgres og ekte barneprosess), ikke verifisert i drift.

Vilkår før noen andre enn eieren bruker registeret: eieren har bekreftet lead-beslutning 1 (personreferanser, §9.1), og EX1 har en personfiltrert leser (§9.2). Til da er registeret en eier-handling på eierens egen maskin.

## 8. Verifikasjon (kommandoer)

```
# som OS-bruker postgres (embedded Postgres nekter root); maks to arbeidere
pnpm exec vitest run --maxWorkers=2 modules/expert-registry/test apps/api/test/wpex0b-expert-registry-*.test.ts ops/nas/test/wpex0b-expert-registry.test.mjs
pnpm exec vitest run --maxWorkers=2 modules/expertise/test modules/erasure/test modules/self-modification/test ops/nas/test
pnpm exec vitest run --maxWorkers=2 modules/core/test/wpsec2 modules/core/test/mc8a- modules/core/test/mc8b- modules/core/test/remediation-2- modules/core/test/wpci0- modules/core/test/wpjx0- packages/contracts/test/program
pnpm check:schema-classes && pnpm check:containment && pnpm typecheck && pnpm lint
node --experimental-transform-types packages/contracts/scripts/program-index.ts report   # Funn: 0 ... Dom: OK
```

**Del b** (2026-12-30, hermetisk, ikke i drift; som OS-bruker `postgres`, høyst to arbeidere): `modules/expert-registry/test`, de fire `apps/api/test/wpex0b-expert-registry-*`-filene og `ops/nas/test/wpex0b-expert-registry.test.mjs`: 18 filer og 761 tester, alle grønne i én kjøring. Kryss-pakke: `expertise` + `erasure` 74 filer og 1597 tester (grønne); `self-modification` + `ops/nas/test` + `policy` 71 filer, 1370 grønne og 1 kjent sandkassefeil (`break-glass-guard`, git «dubious ownership»); kjernens `mc8a`-, `d420`-, `wpmc7`-, `wpd2`- og `wpmc13a-authority`-filer + `packages/contracts/test` 90 filer og 3259 (grønne); `apps/api` `wpmc7`/`wph0`/`wps1`/`d131`/`session-authority` 37 filer og 762 (grønne). Vakt-/skannerfilene (resten av testfilene som leser skjema, migrasjoner eller kildetreet): 238 filer, 6778 grønne og 3 hoppet over, pluss `embedded-postgres-port-lease` alene (71 grønne). Ikke kjørt: `embedded-postgres-ipv4-contention` (henger i sandkassen) og tre SYS1-flytfiler i `modules/system/test/flows` (holdes utenfor vitest-konfigurasjonen; berører ikke registeret), og hele repoets testsuite. `pnpm typecheck` og `pnpm lint` (0 feil; 1 advarsel i en urørt fil), `check:containment`, `check:schema-classes` (ORG_OWNED 229, brudd 0), programindeksens `report` (0 funn) og gitleaks på egne commits er rene.

Mutasjonskontroll del b (bygger): 98 mutanter over publiseringsleddene (i)-(vii) (fjernet, byttet rekkefølge, snudd sammenligning), fagpersonregelen, bindingen og forbruket av godkjenningen, suite-kjeden, eval-registreringen, ankre/katalog/livssyklus og CLI-en, hver anvendt alene med byte-lik gjenoppretting (verktøy og mutantliste utenfor repoet). Testene for de forventede hullene ble skrevet før kjøringen. Første runde drepte 93 av 98. Av de 5 overlevende var 3 testhull (lukket og drept i ny kjøring): hemmelighetsvakten før skjemaet, tilbakekalt-sjekken i eval-registreringen for et rent revisjonsanker (testlisten manglet filen) og rekkefølgen mellom nå-vurderingen og fagpersonregelen. 2 er ekvivalente: avtrykkskontrollen av den lagrede konvolutten (databasens CHECK `expert_evals_digest_ck` gjør et avvik umulig), og `memory_space_id` i identiteten til v2-porten (porten og revisjonsskriveren leser aldri feltet).

**Del a** (2026-12-17, etter fiksrunde 1, hermetisk, ikke i drift; som OS-bruker `postgres`, to arbeidere): `modules/expert-registry/test` 9 filer og 467 tester, `apps/api/test/wpex0b-expert-registry-{cli,flow}.test.ts` 2 filer og 125 tester og `ops/nas/test/wpex0b-expert-registry.test.mjs` 11 tester: til sammen 603 tester, alle grønne i én kjøring (pseudo-terminal-testen i ops-filen hoppes over uten `script` fra util-linux). `modules/expertise/test` + `modules/erasure/test` + `ops/nas/test`: 77 filer og 1555 tester, alle grønne. Vaktene en endring kan velte: 20 filer og 564 tester, alle grønne. `tsc` for registerpakken og `apps/api`, `eslint` på endrede filer, `check:containment` og `check:schema-classes` (ORG_OWNED 213, brudd 0) er rene. Hele repoets testsuite er IKKE kjørt i fiksrunde 1 (om lag 11 filer i minuttet på en delt maskin, 1693 filer). Byggerens egen avbrutte helkjøring (556 av 1693 filer) fanget to vakter som manglet i dekningslisten (`wpsec2-sink-guard` og `wpmc4a-revoke-all-structure`; rettet i commit 13/n), to kjente sandkassefeil (`break-glass-guard`, `wpc3-review1-hardening`) og én lastfeil (`nas-jx-baseline`, grønn alene); de 143 øvrige guard-/skannerfilene som leser skjemaet, migrasjonene eller kildetreet ble kjørt for seg før fiksrunden (2359 tester, alle grønne) og er ikke gjentatt på dagens HEAD. De øvrige filene (uten relasjon til registeret) overlates til CI.

Mutasjonskontroll del a (bygger): 111 mutanter (migrasjonen, tjenesten, leseren, resolveren, hash-kjeden, flagget, CLI-en og importgrafvaktene; de tre siste gjelder sink-skannet i `store.insertVersion` og er alle drept), hver anvendt alene med byte-lik gjenoppretting (verktøyet og mutantlisten ligger utenfor repoet). Første kjøring av de første 108 drepte 90; de 18 overlevende var 17 testhull (lukket med nye tester, så drept) og 1 ekvivalent mutant: `a.contract_version = 2` mot `>= 1` i publiseringssperren er like for alle mulige rader, fordi `approvals` bare tillater `contract_version` NULL eller 2 (`166_approvals_v2.sql:25`) og v1-rader har alle v2-kolonnene NULL; leddet er forsvar i dybden og beholdes.

Mutasjonskontroll del a (fiksrunde 1): 199 nye mutanter, hver anvendt alene med byte-lik gjenoppretting (samme verktøy, utenfor repoet): ferskhet 7, identitet på tvers av rom 12, strukturgrenser og lukkede avvisninger 35, frosne projeksjoner 17, innlesing 25, `expert_id` på projeksjonsradene 9, importgrafvakten 43 (31 egne og 12 av reviewernes) og testhull fra reviewene 51 (17 reviewerfunne og 34 egne). 194 er drept av en assertion; én av dem, en manglende `SET search_path` i overgangsvakten, er drept av vakten `wpshadow1-trigger-search-path` i kjernen og ikke av registerets egne tester, fordi en senere migrasjon skjuler den på en fersk database (sluttilstanden er testet for seg). 5 er dokumentert ekvivalente: `contract_version = 2` i publiseringssperren (samme bevis som over), kontrollen av usikre kodepunkter ved eksport (ingen usikker kodepunkt overlever kompilatoren, og eksporten er hash-verifisert) og tre ledd som en tidligere kontroll gjør overflødige (`version_json IS NULL` i `verify`, fordi romsammenligningen dekker det når begge kolonnene er `NOT NULL`, og tenant-leddet i claim- og kilde-sammenligningen, som `onlyTenant` og lengdesjekken foran dekker). Tre mutanter som ville hengt prosessen eller fylt minnet (fjerning av slutt-på-fil-avbruddet, av strømtaket og av `O_NONBLOCK` i innlesingen) er IKKE kjørt (`NOT VERIFIED`).

Reviewerfunne hull (del a): de to uavhengige reviewene hadde til sammen 20 ulike overlevende mutanter (6 fra A og 16 fra B, 2 felles). Alle er kjørt på nytt mot de nye testene: 18 er nå drept av assertions, og 2 er dokumentert ekvivalente (`contract_version = 2` i publiseringssperren og kontrollen av usikre kodepunkter ved eksport).

## 9. Kjente begrensninger (`DEFERRED`/`PARTIAL`/`NOT VERIFIED`)

- **Databasevernet er en konsistenssperre, ikke signaturverifisering:** en kompromittert skriverrolle med fri SQL, eller en administrator som slår av vaktene, kan sette inn rader som er innbyrdes konsistente. Signatur, utløp og konstitusjon kontrolleres kun i koden.
- **Slette-GUC-en:** en skriver som kan sette `jarvis.erasure_in_progress` kan slette registerrader. Tilbakekallingen består (revisjonsankeret) og manglende rader oppdages (`checkpoint`), men ankrene ligger i samme database og en DBA som slår av triggerne kan endre begge: `PARTIAL` (et eksternt kjedehode-sjekkpunkt er et åpent spørsmål). Ankerspørringen har ingen egen `(tenant_id, type)`-indeks (`DEFERRED`, ytelse).
- **Konstitusjonens beskyttelsesliste** dekker ikke de nye filene (`publish.ts`, `anchors.ts`, `lifecycle.ts`, `professional.ts`, `expert-registry-wiring.ts`, `expert-registry-cli.ts`). Eieren bør legge dem til FØR signering (ikke endret her; protected-path-endringer er eierens).
- **Policyer som krever en andre enhet** avslås alltid: CLI-en har ingen andre-enhetskilde (`PARTIAL`; `request-publish` skriver `MERK`).
- **Fagpersonens identitet** er eier-attestert (`professional:<pseudonym>`, aldri et navn); registeret kan ikke bevise hvem det er. **Modellfeltene** er selvdeklarert og kontrolleres kun mot en lukket katalog. Begge: `PARTIAL`.
- **Modellkatalogen i drift** er kodestandarden: `JARVIS_MODEL_CATALOG` når ikke `migrate`-tjenesten (`PARTIAL`). En modell som bare finnes i en egendefinert katalog gir `model_unregistered`.
- **Ingen monitor** (EX7): ferskhet er eierregistrert, og en monitor som ikke kjører gir ingen `failed`.
- **Ingen klient-UI for signering** (MC7 §18) og **ingen betalingsvei** for en privat pakke uten selskap.
- Personsletting rydder private pakker; selskapets pakker en person bare har registrert slettes ikke av person-scope, og `actor_ref` omskrives ikke (§9.1). Personreferanser i ANDRES dossierer (`user:`-refer i en selskapspakkes eval-konvolutt) pseudonymiseres ikke ved personsletting: `PARTIAL`.
- `PARTIAL`: virksomhetsenhet (BU) har ingen medlemskapskilde (`bu_refs` er tomt); MC8b `RetrievalGuard` er ikke merget, så registeret har eget `onlyTenant` (`DEFERRED` til retrieval kobles). På NAS finnes ingen volummontering, så `--stdin`/`--stdout` brukes og den ordrette karantenekontrollen kjøres bare når `--quarantine` er oppgitt.
- En eksport kan ikke trekke tilbake revisjonsraden hvis filskrivingen etterpå feiler (revisjonen melder heller en utlevering for mye enn for lite). Taket på kanonisk pakketekst er 2 097 152 byte (`pack_too_large`, testet); CLI-en leser et utkast på høyst det dobbelte.
- Fra biblioteket er B-L5, B-L6, F-B6 og I-B7 lukket av registeret (§9.3); A-E2 og `Reflect.get(fn, "constructor")` er fortsatt `DEFERRED`.
- En enhetstilbakekalling (revoke-all) rører ikke publiserte pakker: `published` er et historisk faktum i kjeden, ikke en enhetsbundet autoritet. Etter en kompromittert enhet må berørte versjoner tilbakekalles eksplisitt.
- `NOT VERIFIED`: NAS-drift, ekte signeringsenhet, signert konstitusjon, ytelse under last.

### 9.1 Lead-beslutninger (lead-beslutning under D-497; D-nummeret tildeles i docs-bølgen)

1. **Personreferanse (K5):** `actor_ref` (`user:<person_id>`) på overganger og rader til en selskapspakke bevares ved personsletting som REVISJONSBEVIS (samme presedens som `audit_events.person_id`) og pseudonymiseres ikke i ettertid (kjeden er hash-bundet); oppbevaringen varer til tenant-sletting. `people.person_id` er fritekst i identitetsmodellen, så mønsteret strammes ikke; konvensjonen er «intern id, aldri et navn» (`PARTIAL`). Aktiveringsvilkår: eieren bekrefter beslutningen før noen andre enn eieren bruker registeret.
2. **Tilbakekalling og skriverrollen:** kravet fra del a (den første tilbakekallingsskriveren MÅ komme sammen med et kjedehode-sjekkpunkt eller erasure uten DELETE for runtime-rollen) er oppfylt av revisjonsankrene i `audit_events` (§3.2): en slettet tilbakekalling gjør ikke versjonen brukbar igjen. `PARTIAL` fordi ankrene bor i samme database.
3. **Publiseringssperren er en konsistenssperre:** del b verifiserer signatur og utløp i koden (MC-7s gate), og «nyeste publiserte versjon» er høyeste `seq`.
4. **JX5-09:** matrisetermen er skjerpet; delstrengmatching beholdes, og grensebevisst matching er `DEFERRED` (HYG1).
5. **Mindre punkter:** `zod` er ubrukt i pakken og fjernes i HYG1 (`DEFERRED`). SYS1-harnessen: flyttene til `modules/system` er oppfølging (SYS-INT). Duplikate nøkler i et JSON-utkast og tallformer: siste duplikat vinner (`DEFERRED`). `printRegister` gjengir nøkkelnavn fra eierens egen fil (sanert) (`DEFERRED` til EX1). `expert_registry_lock` kan utføres av app-rollen: låsen er rådgivende, og `JARVIS_EXPERTISE` er en utrullingsbryter, ikke en sikkerhetsgrense.
6. **Rommet bæres av RLS-konteksten:** beholdes som design; bevist med tester (`space-identity.test.ts` og org-isolasjonstesten).

### 9.2 Kjente avgrensninger og krav til EX1

- **Eier-CLI og lesere (`DEFERRED` til EX1):** eier-CLI-en har ingen medlemskapssjekk mot eierens tenant (`--tenant` er det eieren velger på sin egen maskin), og lesere ser begge minnerom. `route --person` er en eier-sonde, ikke en tilgangskontroll. EX1 trenger en personfiltrert leser.
- **Scope-oppslaget skjer utenfor skrivetransaksjonen:** en medlemskapsendring mellom oppslag og skriving fanges ikke.
- **Idempotensnøkkelen er unik per tenant** (ikke per ekspert).
- **Skalering (`DEFERRED` til EX1):** verifisering av hele tenanten og katalogbyggingen re-verifiserer alle rader hver gang, og utdata har ingen tak. EX1 trenger en katalogcache og sideinndeling.
- **Eksistens på tvers av minnerom:** `expert_identity_mismatch` (detalj `space`) viser at en ekspert-id finnes i det andre rommet; akseptert for eier-CLI-en, aldri synlig for en ikke-eier i EX1.
- **Pakketekst er DATA (regel 7):** EX1 må behandle pakketeksten strengt som data, aldri som instruks, også etter verifisering.
- **`compile_report_digest` er en attest** som leseren ikke kan verifisere.
- **EX1 må** hente pakker kun gjennom `buildCatalog`/`routeExperts` (aldri rå SQL), registrere bruk med `recordUsageEvent` og ikke legge til en skrivevei til `published`.
- **Erasure-planen kjører alltid mot de åtte tabellene** og forutsetter migrasjon 190.
- **Migrasjonsrekkefølgen:** migrasjon 190 har lavere nummer enn 250 til 301, men anvendes ETTER dem på en eksisterende database; `SET search_path` på 190s funksjoner er derfor bærende.

### 9.3 Lukkede del a-/biblioteksfunn i del b

- B-L6 (uautentiserte dossierfelt): `user:`-refer må løses mot medlemskap, modellfelt mot lukket katalog, `professional:` er eier-attestert (`PARTIAL`).
- B-L5 (`previous_accepted` uten digest-kjede): registeret bygger sin EGEN suite-kjede fra aksepterte suiter; en innsendt «forrige godkjente» nektes hvis den ikke stemmer (`suite_chain_mismatch`), og en akseptert suite kan ikke falle ut (`suite_chain_dropped`).
- F-B6 (deklarerte modellfelt): lukket katalog i stedet for fritekst (`model_unregistered`); selve deklarasjonen kan fortsatt være usann.
- I-B7 (suite-digest uten oppgaveinnhold): innholdshash per oppgave er påkrevd og bundet i konvolutten og kjeden (`task_content_mismatch`).
- I-B2 (ruteren faller tilbake til en eldre versjon): katalogen har kun den nyeste publiserte versjonen.
- I-B6 (`RecallTarget.risk_class`): fylles av registeret fra lagret manifest, aldri av innsenderen; biblioteket leser det fortsatt ikke (`planRecall` vekter hendelsenes risikoklasse).

## 10. Rollback og av-bryter

Flagget `JARVIS_EXPERTISE` tilbake til `false` (eller fjernet) stopper all skriving (inkludert publisering) og eksport umiddelbart; lesekommandoene virker fortsatt. Ingen tjeneste bruker publiserte pakker ennå, så det finnes ingen kjørende forbruker å stoppe. En publisering angres ved å tilbakekalle versjonen (`recall`), aldri ved å slette rader. Migrasjon 190 er forover-only: eldre kode ignorerer tabellene. Data fjernes med erasure-planen (memory_space eller tenant); en fysisk fjerning av tabellene krever en ny, eksplisitt migrasjon (ikke laget). Kode rulles tilbake med en vanlig revert-commit (importørene `apps/api` og `modules/expert-registry` først, deretter biblioteket).
