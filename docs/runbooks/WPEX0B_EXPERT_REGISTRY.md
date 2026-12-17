# WP-EX0b del a: ekspertregisteret `modules/expert-registry` (HF4 EX-0, migrasjon 190)

**Status: `DORMANT` (bak flagget `JARVIS_EXPERTISE`, AV som standard) og `NOT VERIFIED` mot ekte data, NAS, ekte signeringsenhet og signert konstitusjon. INGENTING er `VERIFIED`.** Dette er del a: skjema, registrering, lesing, verifisering, eksport, sletting og eier-CLI. Del b (evalbevis, publisering, ferskhet, tilbakekall) er IKKE bygget.
Branch `claude/wp-ex0b-expert-registry`. `CORE_DEPENDENCY_DECISION_REQUIRED=false`: registeret er `JARVIS_CANONICAL` (Jarvis eier domenemodellen, D-64), ingen ny leverandør, SaaS eller rammeverk. Biblioteket `@jarvis/expertise` brukes kun gjennom adapterfilen `modules/expert-registry/src/expertise-adapter.ts`.

## 1. Hva er bygget, og hva er ikke bygget

| Kapabilitet | Status | Bevis (test) |
|---|---|---|
| Migrasjon 190: åtte tabeller, RLS på tenant og minnerom, hash-kjedet overgangslogg, triggere, `expert_version_transitions_verify` | `BUILT` (hermetisk testet) | `modules/expert-registry/test/db-backstop.test.ts`, `org-isolation.test.ts`; `pnpm check:schema-classes` |
| Registrering (`registerVersion`): egen kompilering, parse, `version_id` regnet to ganger (kode og database), kanonisk tekst, projeksjoner, idempotens, revisjon, alltid som KANDIDAT | `BUILT` | `registry-flow.test.ts`, `unit.test.ts` |
| Lesing: status, liste, `show`, `verify` (kjede regnet av to uavhengige implementasjoner, og tekst, id, kolonner og projeksjoner), tenant-forfiltrert katalog, rettighetsfiltrert eksport | `BUILT` | `registry-flow.test.ts`, `reader-fake.test.ts` |
| Scope-oppslag (`PgScopeResolver`): selskap og privat person | `PARTIAL` | `org-isolation.test.ts`; virksomhetsenhet (BU) har ingen medlemskapskilde: `DEFERRED` |
| Eier-CLI, prosessinngang og NAS-skript | `BUILT`, `DORMANT` | `apps/api/test/wpex0b-expert-registry-cli.test.ts`, flytsuiten `apps/api/test/wpex0b-expert-registry-flow.test.ts`, `ops/nas/test/wpex0b-expert-registry.test.mjs` |
| Sletting (erasure) av alle åtte tabeller | `BUILT` | flyten `ex.registry.erasure` med ekte `ErasureService` |
| Importgrafvakt og tripwires | `BUILT` | `modules/expert-registry/test/importgraph.test.ts` |
| Evalbevis, publisering (signert v2-godkjenning), ferskhetskontroll, tilbakekall, bruksregistrering, CLI del b | `NOT_BUILT` (del b) | tabellene `expert_evals`, `expert_recall_events` og `expert_usage_events` finnes, men ingen kode skriver dem |
| HTTP-ruter, modellverktøy, jobber, router og retrieval (EX1 og senere) | `NOT_BUILT` (utenfor omfang) | `importgraph.test.ts`: `server.ts`, `main.ts` og `worker-main.ts` nevner ikke registeret |

Flytene (navn i flytsuiten): `ex.registry.import_verify`, `.org_isolation`, `.flag_off`, `.export_rights`, `.reverify`, `.db_backstop`, `.erasure` og `.process` (ekte barneprosess mot ekte Postgres).

## 2. Kobling: hva er koblet, hva er ikke

- **Eneste inngang:** `ops/nas/expert-registry.sh` kjører `migrate`-tjenesten (`docker compose run --rm --no-deps migrate node --experimental-transform-types apps/api/src/expert-registry-main.ts ...`). Den leser flagget og eierens identitet, kobler til som RUNTIME-rolle (aldri admin; en superbruker eller BYPASSRLS-rolle nektes med `runtime_db_role_unsafe`), og kaller `runExpertRegistryCli` (`apps/api/src/expert-registry-cli.ts`), som bruker `@jarvis/expert-registry` og `@jarvis/expert-registry/writer`. Samme mønster som `org-admin`, `device-trust` og `authority-policy` (D-131): en eksplisitt eier-handling på eierens egen maskin.
- **IKKE koblet:** api (`server.ts`, `main.ts`), worker (`worker-main.ts`), modellverktøy, ruter og jobber er uendret og nevner ikke registeret (vakten i `importgraph.test.ts`). Med flagget AV er api og worker byte-like `main`. Importgrafen lar kun eier-CLI-en importere skrive-flaten (`ALLOWED_WRITER_IMPORTERS`).
- **Flagget `JARVIS_EXPERTISE`** (kun `migrate`-tjenestens miljø; `infra/local/service-env.mjs`, `docker-compose.yml`, `.env.example`): nøyaktig `true` = på; usatt, tom eller `false` = av; alt annet (`TRUE`, `1`, `yes`, `true ` med mellomrom) er ugyldig og nektes med exit 2 (aldri en stille av/på). AV: `import` og `export` nektes HELT (også som dry-run) med `expertise_disabled` og null databasetilgang; lesekommandoene virker og sier at flagget er av.

## 3. Kommandoer, klasser og exit-koder

Alle kommandoer tar `--tenant <id>`. `import` og `export` er en DRY-RUN uten `--confirm <tenant-id>`, og `--confirm` må være NØYAKTIG tenant-id-en. På NAS brukes `--stdin` og `--stdout` (ingen volummontering er satt opp).

| Kommando | Virkning | Klasse (D-41: styrer HVORDAN, ikke OM) |
|---|---|---|
| `status` | flagget, om migrasjon 190 er kjørt, tellere; skriver aldri | A (lesing) |
| `list`, `show --version <exv1_...>`, `verify [--expert <id>]` | eksperter og versjoner, én re-verifisert versjon (aldri pakketeksten), full verifisering | A (lesing) |
| `import (--file <sti> \| --stdin) [--quarantine <kilde-id>=<sti>]...` | registrerer et utkast som KANDIDAT (publiserer aldri); registeret kompilerer selv | B (skriving i eierens eget register, revisjonsført) |
| `export --version <exv1_...> (--out <sti> \| --stdout) [--audience <scope>]` | rettighetsfiltrert utlevering (kilder uten eksportrett utelates; kun tellere vises); en bekreftet eksport skriver en revisjonsrad | B (utlevering, revisjonsført) |

Publisering er D-banen (signert v2-godkjenning) og kommer i del b; tilbakekall er en innstramming. Exit: 0 = ok/dry-run; 2 = feil bruk, ugyldig input eller flagg, feil bekreftelse (ingenting gjort); 3 = avvist av reglene eller databasen (inkludert flagget AV for `import`/`export` og migrasjon 190 ikke kjørt). Utskrift går gjennom `terminalSafe`; pakketekst, claim-tekst og funn av hemmeligheter gjengis aldri (heller ikke i feil og revisjon).

## 4. Tabeller og låser (migrasjon 190)

Åtte tabeller, alle `ORG_OWNED` med FORCE RLS på `jarvis.tenant_id` og en RESTRICTIVE minnerom-policy (`private` ligger i `personal`, alt annet i `business`, andre rom avvises): `experts`, `expert_versions`, `expert_claims`, `expert_sources`, `expert_evals`, `expert_recall_events`, `expert_usage_events` og `expert_version_transitions`. Hver rad merkes med tenant, minnerom, aktør-ref (pseudonym `user:`/`service:`), kilde og `task_id`/`session_id`. `jarvis_app` har SELECT, INSERT og DELETE (aldri UPDATE; DELETE kun i en slettetransaksjon, `jarvis.erasure_in_progress = 'true'`).

- Tilstanden til en versjon er aldri en kolonne: den utledes av overgangsloggen `expert_version_transitions` (`registered`, `published`, `recalled`, `freshness_checked`), hash-kjedet per (tenant, ekspert). Denne loggen er kunnskapens endringsregister; tenantdata skrives ikke til den globale `evolution_change_ledger`.
- `version_id` regnes på nytt av databasen (innholdshash over pakkens kanoniske JSON) og er unik per tenant, ikke på tvers av tenanter. En pakke med scope `global` er en rad i tenanten som registrerte den og er kun synlig der; scope `empire` avvises lukket i koden (`scope_unresolvable`). Scope `restricted` lagres ugjennomsiktig og gir aldri tilgangsreferanser.
- Publiseringssperren (en `published`-rad krever et akseptert eval-dossier og en v2-godkjenning i `approvals`) er en KONSISTENSSPERRE, ikke signaturverifisering: signatur og konstitusjon kontrolleres av godkjenningsporten og konstitusjonsporten i koden (del b).
- Lesestien validerer HVER rad på nytt før den returneres: en rad fra feil tenant fjernes, telles og gir en revisjonsrad; pakketeksten parses på nytt og `versionIdOf(canonical_json)` må stemme.
- Projeksjonsradene (claims og kilder) sammenlignes med pakketeksten på tenant, ekspert, minnerom og innholdskolonnene; en rad som navngir en annen ekspert enn versjonen gir `projection_mismatch` (`integrity_failed`). Proveniens-kolonnene på radene (aktør, kilde, oppgave, sesjon og opprettelsestid) kontrolleres IKKE av leseren: den autoritative kopien ligger i den hash-bundne `registered`-overgangen.

## 5. Sikkerhetsflater (for uavhengig review)

- **Vakter som er endret (ingen er svekket):** `PLANNED_EXPERT_TABLES` i `modules/expertise/test/guard-lib.ts` fikk `expert_version_transitions`; `ALLOWED_IMPORTERS` og `ALLOWED_DECLARERS` i `modules/expertise/test/guards-repo.test.ts` er nøyaktig adapterfilen og pakken; A-E3 er lukket for SQL-delene (se `WPEX0AC_EXPERTISE_CORE.md` §8); `POOL_OWNERS` i `modules/core/test/wpg2c-pool-connect-timeout.test.ts` har `apps/api/src/expert-registry-main.ts` (tjeneste `migrate`). To flere klassifiseringer (kun tillegg, ingen svekket): `modules/core/test/fixtures/secret-sink-baseline.json` fører de fem nye skrivingene i `store.ts` (fire `safe`, formatsjekkede id-er/enum/avtrykk; én `verified`: `expert_versions.canonical_json`, den eneste fritekstkolonnen, som i tillegg til de to lagene i `service.ts` skannes av `store.insertVersion` rett før innsettingen), og `modules/owner-controls/test/wpmc4a-revoke-all-structure.test.ts` har `expert_version_transitions` som «ikke en autoritet» (kun en kopi av godkjennerens enhets-ID).
- Importgrafen (`importgraph.test.ts`): kun adapteren importerer `@jarvis/expertise`; `pg` kun som type; ingen omgivelsesautoritet (`process`, `globalThis`, `fetch`, `eval`, `Function`) i pakkens kildekode; SQL-skriving kun i `store.ts`; tool-gateway, policy, core, contracts, expertise og erasure importerer aldri pakken. Vakten er en TRIPWIRE, ikke en sikkerhetsgrense og ikke bevis: den leser dekodede strengverdier, slår sammen bokstavelige biter, analyserer alle filer uten forhåndsfiltrering på tekst, og flagger ikke-bokstavelig lasting (`import()`, `require`, `createRequire`) i all produksjonskode. Den virkelige grensen er rettigheter og RLS.
- Ubetrodd innhold: pakketeksten er data, aldri instruks; karantenerte råkilder kan ikke leses ut igjen (`quarantineRawText`); utskrift er terminalsikker; en eksportfil opprettes eksklusivt (modus 0600) FØR revisjonsraden skrives.

## 6. Sletting (erasure)

Alle åtte tabeller er med i erasure-planen (`modules/erasure/src/plan.ts`, barn før foreldre, hele kjeder): memory_space-sletting, personsletting av private pakker (`experts.owner_person_id`) og tenant-scope. Se `docs/DATA_ERASURE.md` og behandlingsoversikten `docs/security/PROCESSING_INVENTORY.md`. Revisjonsrader (`audit_events`, kun id-er og tellere) er append-only og overlever sletting.

## 7. Aktivering og verifikasjon på NAS (eier; `NOT VERIFIED`)

1. Kjør migrasjonene som vanlig (190 er additiv, ingen eldre data berøres). `ops/nas/expert-registry.sh status --tenant tenant-<slug>` skal si at flagget er AV og at migrasjon 190 er kjørt.
2. Vil eieren bruke registeret: legg `JARVIS_EXPERTISE=true` i `.env` på NAS (kun `migrate`-tjenesten leser det; ingen omstart av api eller worker).
3. `import ... --stdin < utkast.json` uten `--confirm` viser en DRY-RUN; gjenta med `--confirm tenant-<slug>` for å registrere som KANDIDAT. `verify` og `list` viser kjede og tilstand. Uten `--quarantine` kjører ikke den ordrette kontrollen mot råkilder (dry-run sier det).
4. `export ... --stdout --confirm tenant-<slug> > pakke.json` utleverer kun det mottakeren har rett til, og revisjonsfører utleveringen.

Ingenting av dette er kjørt på NAS. Hermetisk testet (embedded Postgres og ekte barneprosess), ikke verifisert i drift.

## 8. Verifikasjon (kommandoer)

```
# som OS-bruker postgres (embedded Postgres nekter root); maks to arbeidere
pnpm exec vitest run --maxWorkers=2 modules/expert-registry/test apps/api/test/wpex0b-expert-registry-cli.test.ts apps/api/test/wpex0b-expert-registry-flow.test.ts ops/nas/test/wpex0b-expert-registry.test.mjs
pnpm exec vitest run --maxWorkers=2 modules/expertise/test modules/erasure/test
pnpm exec vitest run --maxWorkers=2 modules/core/test/wpsec2-sink-guard.test.ts modules/owner-controls/test/wpmc4a-revoke-all-structure.test.ts
pnpm check:schema-classes && pnpm check:containment && pnpm typecheck && pnpm lint
```

Siste kjøring (2026-12-17, hermetisk, ikke i drift): `modules/expert-registry/test` 7 filer og 325 tester, `apps/api/test/wpex0b-*` 2 filer og 110 tester, `ops/nas/test/wpex0b-expert-registry.test.mjs` 10 tester, og `modules/expertise/test` + `modules/erasure/test` + `ops/nas/test` 77 filer og 1554 tester: alle grønne. Hele testsuiten ble startet, men avbrutt etter 556 av 1693 filer (om lag 11 filer i minuttet på en delt maskin). Den fanget to vakter som manglet i dekningslisten (`wpsec2-sink-guard` og `wpmc4a-revoke-all-structure`; rettet i commit 13/n), to kjente sandkassefeil (`break-glass-guard`, `wpc3-review1-hardening`) og én lastfeil (`nas-jx-baseline`, grønn alene). De 143 øvrige guard-/skannerfilene som leser skjemaet, migrasjonene eller kildetreet ble kjørt som egen målrettet kjøring: 2359 tester, alle grønne. Til sammen er 834 av 1693 filer kjørt minst én gang; de øvrige (uten relasjon til registeret) overlates til CI.

Mutasjonskontroll: 111 mutanter (migrasjonen, tjenesten, leseren, resolveren, hash-kjeden, flagget, CLI-en og importgrafvaktene; de tre siste gjelder sink-skannet i `store.insertVersion` og er alle drept), hver anvendt alene med byte-lik gjenoppretting (verktøyet og mutantlisten ligger utenfor repoet). Første kjøring av de første 108 drepte 90; de 18 overlevende var 17 testhull (lukket med nye tester, så drept) og 1 ekvivalent mutant: `a.contract_version = 2` mot `>= 1` i publiseringssperren er like for alle mulige rader, fordi `approvals` bare tillater `contract_version` NULL eller 2 (`166_approvals_v2.sql:25`) og v1-rader har alle v2-kolonnene NULL; leddet er forsvar i dybden og beholdes.

## 9. Kjente begrensninger (`DEFERRED`/`PARTIAL`/`NOT VERIFIED`)

- Databasevernet er en konsistenssperre og en siste skanse, ikke en kryptografisk garanti: en skriver med fri SQL kan sette erasure-GUC-en og slette, og en administrator som deaktiverer triggerne kan skrive om en kjede. Et kuttet hale er en gyldig, kortere kjede uten eksternt sjekkpunkt (ikke oppdagbart; testet og dokumentert).
- Personsletting rydder private pakker; selskapets pakker en person bare har registrert slettes ikke av person-scope, og `actor_ref` (et pseudonym, aldri et navn) på dem omskrives ikke. Personreferanser i andres dossierer pseudonymiseres ikke.
- `PARTIAL`: virksomhetsenhet (BU) har ingen medlemskapskilde (`bu_refs` er tomt); MC8b `RetrievalGuard` er ikke merget, så registeret har eget `onlyTenant` (`DEFERRED` til retrieval kobles).
- `PARTIAL`: karantenefiler for råkilder krever en sti inne i containeren; på NAS finnes ingen volummontering, så `--stdin`/`--stdout` brukes og den ordrette kontrollen kjøres bare når `--quarantine` er oppgitt.
- En eksport kan ikke trekke tilbake revisjonsraden hvis filskrivingen etterpå feiler (revisjonen melder heller en utlevering for mye enn for lite). Taket på kanonisk pakketekst er 2 097 152 byte (`pack_too_large`, testet); CLI-en leser et utkast på høyst det dobbelte.
- Fra biblioteket forblir `DEFERRED` til del b/EX1: uautentiserte dossierfelt (B-L6), `previous_accepted` uten digest-kjede (B-L5), suite-digest uten oppgaveinnhold (I-B7) og lukket modellregister (F-B6). A-E2 og `Reflect.get(fn, "constructor")` er fortsatt `DEFERRED`.
- Ferskhet (I-B4) er definert og testet i leseren (`freshnessSnapshotOf`; `unit.test.ts` for alle rekkefølger, `registry-flow.test.ts` mot ekte database): en feilet kontroll (`failed`) nullstiller `last_verified_at` og slår `monitor_failed` på; en ny `verified` setter ny dato og slår både `monitor_failed` og `source_changed_since_verified` av; `source_changed` beholder datoen og slår kun kildeflagget på; `recalled` er endelig uansett rekkefølge; `window_days` 1..3650 håndheves ved registrering (pakkeskjemaet og CHECK-en). Det del b fortsatt MÅ bygge: koden som legger `freshness_checked`-overgangene (`verified`, `failed`, `source_changed`) fra en monitorkjøring. I dag skriver ingen kode dem utenom testene, og en monitor som ikke kjører gir ingen `failed`-overgang; det må del b løse.
- En enhetstilbakekalling (revoke-all) rører ikke publiserte pakker: `published` er et historisk faktum i kjeden, ikke en enhetsbundet autoritet. Å trekke en pakke tilbake etter en kompromittert enhet krever en egen `recalled`-overgang; recall-kontrollene hører til EX8 (`DEFERRED`).
- `NOT VERIFIED`: NAS-drift, ekte signeringsenhet, signert konstitusjon, ytelse under last.

## 10. Rollback og av-bryter

Flagget `JARVIS_EXPERTISE` tilbake til `false` (eller fjernet) stopper all skriving og eksport umiddelbart; lesekommandoene virker fortsatt. Migrasjon 190 er forover-only: eldre kode ignorerer tabellene, og ingenting annet leser dem. Data fjernes med erasure-planen (memory_space eller tenant); en fysisk fjerning av tabellene krever en ny, eksplisitt migrasjon (ikke laget). Kode rulles tilbake med en vanlig revert-commit (importørene `apps/api` og `modules/expert-registry` først, deretter biblioteket).
