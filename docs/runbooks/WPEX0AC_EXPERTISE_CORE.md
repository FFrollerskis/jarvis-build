# WP-EX0a/EX0c: ekspertkjernen `modules/expertise` (HF4 EX-0, rent bibliotek)

**Status (2026-12-01): BYGGET OG TESTET I SANDKASSEN som rent bibliotek (ingen DB, ingen runtime-kobling, ingen modellkall, ingen flagg, ingen migrasjoner). `BUILT_UNWIRED` og `DORMANT`: ingen modul eller app importerer pakken ennå. `NOT VERIFIED` mot ekte data og NAS. INGENTING er `VERIFIED`.**
Beslutninger: designvalgene i §7 føres i beslutningsloggen av lead; denne grenen rører ikke `DECISIONS_AND_ASSUMPTIONS.md`, `OPEN_QUESTIONS.md`, `FINDINGS_LEDGER.md`, `PROJECT_STATUS.md`, `CLOSURE_MATRIX_HF1_HF2.md`, `OWNER_ACTIONS_HF1_HF2.md`, `CLAUDE.md` eller `CANONICAL_SPEC.md`.
Branch `claude/wp-ex0ac-expertise-core`. `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør, SaaS eller rammeverk (kun `zod`, som repoet allerede bruker, og `node:crypto`). Eneste endringer utenfor pakken: én alias-linje i rotens `vitest.config.ts` (`@jarvis/expertise`) og importøren i `pnpm-lock.yaml`.

## 1. Hva er bygget

`BUILT_UNWIRED` = bygget og testet, men ingen importør. `PARTIAL` = den rene delen er bygget her; planen legger resten (kobling, lagring, utførelse) i en senere pakke som er nevnt i kolonnen. Tall i testkolonnen er antall tester per fil (vitest-JSON fra siste kjøring).

| Krav | Status | Kode (`modules/expertise/src/`) | Test (`modules/expertise/test/`) |
|---|---|---|---|
| K1 Pakkeskjema, `.strict()` overalt, ingen autoritetsnøkler (X16, X57, N08) | `BUILT_UNWIRED` | `pack-schema.ts`, `authority-keys.ts:44` (`findAuthorityKeys`, fail-closed ved dybde og sykel), `primitives.ts:99` (`locatorIssue`) | `pack-schema` (75), `authority-keys` (104), `guards-schema` (8) |
| K2 Uforanderlig versjons-ID, innholdshash (X16) | `BUILT_UNWIRED` | `canonical.ts:89` (`canonicalJson`), `:110` (`versionIdOf`), `:118` (`canonicalPackJson`) | `canonical` (22, inkl. gylden vektor) |
| K3 Fire lag skilt (X08) | `BUILT_UNWIRED` | `layers.ts:63` (`tagLayer`), `:91` (`crossLayer`), `:112` (`composeContext`) | `layers` (12) |
| K4 Claim-proveniens og taint-algebra (X34) | `BUILT_UNWIRED` | `evidence.ts:90` (`combineTaint`), `:118` (`ceilingOfTaint`), `scope.ts`, `provenance.ts:69` (`analyzeProvenance`), `:166` (`deriveMaxPackScope`), `:214` (`audienceViolations`), `:260` (`deriveClaim`) | `taint-algebra` (17), `scope-lattice` (8), `provenance` (26) |
| K5 Global publiseringsport (X35, T09) | `BUILT_UNWIRED` | `publication-gate.ts:107` (`evaluatePublication`), `:175` (`evaluateGlobalPublication`) | `publication-gate` (28) |
| K6 Rettighetsalgebra og rettighetsfiltrert eksport (X23, T10) | `BUILT_UNWIRED` | `rights.ts:118` (`evaluateSourceRights`), `:158`, `:165`, `export-filter.ts:42` (`filterPackByRights`), `:144` (`findExportLeaks`) | `rights` (16), `export-filter` (28) |
| K7 Verktøykrav-validator mot injisert katalog (X20) | `BUILT_UNWIRED` | `tool-requirements.ts:112` (`validateToolRequirements`) | `tool-requirements` (28) |
| K8 Injeksjons-kompilerport (X17) | `BUILT_UNWIRED` | `injection-port.ts:142` (`scanForInjection`), `:182` (`neutralizeText`), `:213` (`quarantineRawText`), `:248` (`findVerbatimSourceText`), `compile-gate.ts:59` (`compileDraftPack`) | `injection-port` (40), `compile-gate` (19) |
| K9 Generert scope-/rettighetssuite (X42) | `BUILT_UNWIRED` (kjørt mot fixturer; ekte data er EX5) | `scope-rights-suite.ts:140` (`buildScopeRightsSuite`), `:511` (`runScopeRightsSuite`) | `scope-rights-suite` (26, inkl. ødelagte subjekter som MÅ feile) |
| K10 Tripwires og CI-vakter (X01, X57, N01-N08) | `BUILT_UNWIRED` (vaktene kjører i pakkens egen testmappe) | (ingen kildekode) | `guards-imports` (15), `guards-repo` (10), `guards-schema` (8) |
| K11 Expert Router (X10, X33) | `PARTIAL` (ren funksjon her; kobling er EX1) | `router.ts:171` (`routeExperts`) | `router` (27) |
| K12 Freshness-tilstandsmaskin (X45) | `PARTIAL` (tilstand og policy; monitoren eies av EV-10/EV-19, EX7) | `freshness.ts:40`, `:64`, `:100`, `:125` | `freshness` (51) |
| K13 Recall-planlegger (X51) | `PARTIAL` (plan som data; utførelsen er EX8) | `recall.ts:139` (`planRecall`), `:221` (`evaluateRecallClosure`) | `recall` (27) |
| K14 Eval-publiseringsport (X41, T11, T12) | `PARTIAL` (nødvendig, ikke tilstrekkelig: eierens godkjenning gjenstår; EX5 leverer dossieret) | `eval-gate.ts:316` (`evaluateEvalPublication`), `:163` (`isIndependentGrader`), `:189` (`assertSuiteNotEasier`) | `eval-gate` (78) |
| K15 Cache-nøkkelregler (X31) | `PARTIAL` (regler; selve cachen er EX1/EX8) | `cache-key.ts:64` (`buildExpertCacheKey`), `:90` (`resolveCacheHit`) | `cache-key` (23) |
| K16 Finansieringsvalidator (X27, T15, D-EX-10) | `PARTIAL` (ren validator; jobbstart og Authority Plane-kobling er EX3) | `funding.ts:112` (`evaluateJobFunding`), `:88` (`requireValidatedFunding`) | `funding` (23) |
| K17 Avhengighetskontrakt (X02, D-EX-11) | `PARTIAL` (maskinlesbar kontrakt; ingen kobling til HF6-indeksen) | `dependency-contract.ts:120` (`evaluatePhaseGate`) | `dependency-contract` (24) |

Sum: 24 testfiler, 735 tester, alle bestått. Kode: 23 filer (4686 rader) i `src/`, 26 filer (7293 rader) i `test/`.

## 2. Flagg, miljø, migrasjoner og drift: ingen

- Ingen miljøvariabler, ingen flagg, ingen migrasjoner, ingen compose-endringer, ingen nye tabeller. `JARVIS_*`-flaggene er uberørt.
- Ingen importør: `apps/*` og alle `modules/*` er uendret. Standard drift på NAS er byte-lik før og etter denne pakken.
- Pakken skriver aldri til disk, nettverk eller database og leser ingen klokke: tid kommer inn som `now`, referanser til organisasjoner kommer inn som opake MC-referanser, og katalogen over verktøy kommer inn som en injisert lese-port (`CapabilityCatalog`).
- Avhengigheter: `@jarvis/contracts` (kanonisk JSON, sensitivitet), `@jarvis/self-modification` (kun radar-sonens `ingestRadarItem`, `sanitizeUntrustedText`, `INJECTION_PATTERN_IDS`, via `injection-port.ts`), `zod`. Vaktene håndhever at alt `src/` importerer står i `dependencies` (D-423), at ingen leverandør-SDK importeres, og at `modules/tool-gateway`, `modules/policy` og `modules/core` aldri importerer `@jarvis/expertise` (syklusvern).

## 3. Slik bruker senere pakker biblioteket

Alle porter er rene funksjoner som tar `now` og ukjent input, og de feiler lukket med strukturerte årsaker.

1. **Registeret (EX0b)** parser med `parseExpertPack`, beregner `versionIdOf`, lagrer `canonicalPackJson` (samme bytes som ble hashet), kjører `evaluatePublication` for målscopet og `evaluateEvalPublication` med eval-dossieret, og krever eierens godkjenning (porten sier aldri «publiser»). Registeret må levere `previous_accepted` per suite fra sin egen lagring, og avvise en suite-versjon som går ned.
2. **Verktøy (EX1)** kaller `validateToolRequirements` med en katalog bygget av `catalogFromEntries`; resultatet gir ingen rettighet (Policy Gateway er alene autoritativ). Ruteren (`routeExperts`) og cache-reglene (`buildExpertCacheKey`, `resolveCacheHit`) leser en projeksjon fra registeret.
3. **Anskaffelse (EX3/EX4/EX5)** bygger utkast fra karantenekilder, kompilerer med `compileDraftPack` (setninger med injeksjonsmønstre fjernes, aldri escapes), validerer finansiering med `evaluateJobFunding` før Authority Plane, og leverer eval-dossier for `evaluateEvalPublication`. Suiten `buildScopeRightsSuite`/`runScopeRightsSuite` kan kjøres mot den virkelige håndhevelsen via `SuiteOps`.
4. **Recall (EX8)** kaller `planRecall` og utfører handlingene i rekkefølge (blokker først), og lukker først når `evaluateRecallClosure` sier `can_close`.
5. **Fasestyring** bruker `evaluatePhaseGate(contracts, required, { now })` før en EX-fase starter.

## 4. Sikkerhetsflater (for reviewer)

| Flate | Hvor | Hva skal holde |
|---|---|---|
| Rettighetsalgebra, fail-closed | `rights.ts:118`, `:158`, `:165` | Kun eksplisitt `granted` slipper gjennom; utløpt lisens stenger alt; forfalt gjennomgang stenger ny varig bruk, deling og eksport (ikke tilgang); `unknown` er aldri «ja» |
| Global-renhet og org-isolasjon | `publication-gate.ts:107`, `provenance.ts:214` (`audienceViolations`, delt av porten og eksporten), `evidence.ts:118` | Intern proveniens (også via avledning) gir aldri Global; opphav fra en annen organisasjon avvises; taint slettes aldri av omskriving |
| Eksport er fravær, ikke maskering | `export-filter.ts:42`, `:144` | Det som ikke kan eksporteres (og alt som hviler på det, transitivt) er borte uten spor; lekkasjekontrollen er ikke vakuøs |
| Injeksjon er data, ikke instruksjon | `injection-port.ts:96` (`foldForScan`), `:182`, `compile-gate.ts:59` | Setninger med funn fjernes (fixpunkt, ellers avvist); tag-tegn avviser feltet; raatekst kan ikke hentes ut av karantenehåndtaket og kan ikke kopieres ordrett inn i en pakke |
| Ingen autoritet i en pakke | `authority-keys.ts:23`, `pack-schema.ts` | Ingen `tools_granted`/`budget`/`credentials`/`authority`/`policy_override`-lignende nøkkel på noe nivå; uskannbar struktur feiler lukket |
| Pakkeinnhold blir aldri minne | `layers.ts:63` | En pakke eller claim kan ikke merkes som memory/company_knowledge/current_context, heller ikke ved cast |
| Eval-port | `eval-gate.ts:163`, `:316` | Risiko fra pakken; dossier bundet til versjon, suite-digest og resultatversjon; modell-grader uavhengig kun når provider OG modellfamilie skiller seg fra alle byggermodeller (ukjent = ikke uavhengig); policy kan kun strammes |
| Forseglet finansiering | `funding.ts:95` (`seal`), `:88` | Kun `evaluateJobFunding` kan lage `ValidatedFunding`; ingen anonym delt kostnad |
| Recall og cache | `recall.ts:139`, `cache-key.ts:90` | Blokker før alt annet; recalled versjon gir aldri cache-treff |

## 5. Verifikasjon (kommandoer)

```
export HOME=/tmp/pg-home npm_config_manage_package_manager_versions=false PATH=/opt/node22/bin:$PATH NODE_OPTIONS=--max-old-space-size=2048
pnpm exec vitest run --maxWorkers=2 modules/expertise/test     # 24 filer, 735 tester (ingen DB: kan kjøres som root)
(cd modules/expertise && pnpm run typecheck)
pnpm exec eslint modules/expertise
pnpm -r --workspace-concurrency=2 run typecheck && pnpm lint && pnpm check:containment
```

Vaktene som kan påvirkes av en ny pakke og et nytt alias er kjørt etter flettingen med `origin/main` (`66bdc08a`) og bestått: `modules/core/test` (`d212-voice-gateway-compose-wiring`, `d240-db-bootstrap-compose-wiring`, `d339-browser-gateway-compose-wiring`, `d396-fake-export-guard`, `d398-doc-banners`, `d398-vacuous-test-guard`, `d420-processing-inventory`, `wpj-closure-matrix`) og `packages/contracts/test` (`d423-runtime-deps-guard`, `env-drift`) = 96 tester. `remediation-2-compose-isolation`: 34 av 40 bestått; de 6 testene mot ekte Postgres kan ikke kjøres som root i sandkassen (`initdb` nektes) og er `NOT RUN` her (pakken rører ikke compose eller infrastruktur-SQL). `pnpm -r --workspace-concurrency=2 run typecheck` (36 pakker), `pnpm lint` og `pnpm check:containment` gir exit 0 på samme tre.

## 6. Mutasjonstesting

153 mutanter mot `src/` (tabell over taint-kombinasjon, rettighetsutledning, fail-closed-grener, publiseringsporter, grader-uavhengighet, cache-nøkkel, freshness-overganger, recall-impact, versjonshash, ruter, finansiering og avhengighetsgate). Første runde: 146 drept, 6 overlevde, 1 syntaktisk ugyldig. De overlevende var fem testhull (grensen for forfalt gjennomgang, eksport av innhold som siterer en sperret kilde direkte, uavhengig grading av faktasuiter for middels risiko, passord-kun-URL i lokator, skuddårsregelen), som er lukket med nye tester, og én ekvivalent mutant (`-0` til `0` i `canonical.ts`: `JSON.stringify(-0)` gir allerede `"0"`). Etter fiksene: 152 av 153 drept, 1 ekvivalent. Hver mutant er anvendt alene på de committede kildene (driveren krever en ren `src/` før start), og filen gjenopprettes byte-likt (verifisert med hash) etter hver mutant. Driveren og mutantlisten ligger utenfor repoet.

## 7. Designvalg som er bygget inn (forslag til beslutningsloggen)

1. **Taint er en mengde-etikett** (klasser, opphav, rettighetsgrenser, begrensninger); kombinasjon er union (kommutativ, assosiativ, idempotent, monoton). Pakkens scope utledes av taint-grensen, aldri av hva forfatteren kaller den.
2. **Scope-gitter** med `business_unit` og `restricted` usammenlignbare (meet = `private`) og grensen `none` («kan ikke lagres varig»).
3. **Rettigheter**: fem separate rettigheter per kilde; `unknown` og `denied` stenger; eksport er en egen rett; forfalt gjennomgang er strengere enn tilgang.
4. **Versjons-ID** `exv1_` + SHA-256 over domeneprefiks + kanonisk JSON av skjema-parset pakke (NFC, sorterte nøkler, trygge heltall, `-0` til `0`). Evals i pakken er kun suite-referanser (id, versjon, digest, art); resultater ligger utenfor hashen og peker på versjons-ID.
5. **Grader-uavhengighet** sammenlignes på provider OG modellfamilie mot alle byggermodeller; ukjent er ikke uavhengig; en tom byggerliste er `builder_unknown`. Høy risiko krever i tillegg holdouts (minst 5 forankrede, holdt utenfor bygging, attestert av en annen enn byggeren), menneskelig review (initial og periodisk, 180 dager), suite-review og «ikke lettere»-kontroll. Middels risiko krever uavhengig grading av domene- og faktasuiter.
6. **Freshness**: startilstand `unknown`; `monitor_recovered` gir `unknown`, ikke `fresh`; `recalled` er terminal; høy risiko blokkeres når tilstanden ikke er `fresh`; lavere risiko brukes med synlig degradert konfidens.
7. **Router**: ren og deterministisk; avvisninger har prioriterte årsakskoder; scope er sammenligning av opake MC-referanser (ingen ACL); en høyrisiko-oppgave krever eksplisitt jurisdiksjonsdekning (`GLOBAL` er ikke nok); freshness vurderes mot den strengeste av oppgavens og pakkens risiko.
8. **Cache-nøkkel**: SHA-256 over kanonisk JSON av versjon, sensitivitet, scope, org, skive og kombinasjonsstatus, med domeneprefiks; en org som ikke eier scopet kan ikke få nøkkel.
9. **Recall**: planen er data med stabile idempotensnøkler; impact = risiko x type x handlingsklasse x bindende x bruk etter recall; lukking krever evidens for review, erstatning/tilbakerulling og varsler.
10. **Finansiering**: Global gir platform, Empire gir empire med enten sponsor eller godkjent fordeling (10 000 basispoeng), selskapsscope gir company; plattformens betaler er en `operator:`-referanse; en privat pakke uten selskap har ingen betaler og blokkeres.
11. **Avhengighetskontrakt**: transitiv, sykler og duplikater avvises, endret etter verifisering og versjon utenfor intervall krever re-estimering; reservemodus oppgis per blokkert avhengighet.
12. **Injeksjonsport**: tynn adapter over radar-sonen (ingen kopi av mønstrene) pluss egen Unicode-herding (NFKC, usynlige tegn, homoglyfer, strukturelle markører); setningsvis fjerning med fixpunkt; råtekst i karantene bak et håndtak uten uthenting.
13. **Lag**: `LayerItem` er merkevare-typet og sjekket i kjøretiden; pakkeinnhold kan kun være `expertise`.

## 8. Kjente begrensninger og `NOT VERIFIED`

- Proveniens beregnes fra den DEKLARERTE avledningsgrafen. Omskriving uten en deklarert `derived_from`-kant kan biblioteket ikke oppdage; kompilerporten og EX5 må bygge grafen fra kildene.
- Injeksjonsskanningen er regelbasert (radar-mønstre pluss strukturelle markører): én forsvarslinje. Modellbasert skanning og eval-suiter er EX4/EX5. Bredere mønstre kan nøytralisere en legitim setning; det rapporteres i kompileringsrapporten.
- Homoglyftabellen er best effort, ikke en komplett confusables-tabell.
- Medlemskap og organisasjonstilhørighet avgjøres av MC; biblioteket sammenligner kun opake referanser.
- `previous_accepted` i eval-dossieret og `Builder.models` oppgis av kalleren; biblioteket kan ikke vite om de er fullstendige. Registeret (EX0b) eier sannheten og må avvise tilbakeføring av suite-versjon.
- Standardverdiene (minst 5 holdouts, passrater, 180 dagers review, konfidensmultiplikatorer, impact-vekter) er foreslåtte standarder; kallere kan kun stramme dem inn.
- Alt er kjørt mot fixturer. `NOT VERIFIED`: ekte data, ekte modeller, ekte registre, ytelse under last. Ingen NAS-trinn finnes for denne pakken.

## 9. Eierhandlinger

Ingen. Ingen NAS-trinn, ingen credentials, ingen flagg å slå på. Eieren må beslutte spørsmålene som føres som Q-forslag i sluttrapporten (blant annet hvor publiseringsgodkjenningen bor, fagpersonkrav for juridisk og medisinsk, og hvem som betaler for en privat pakke uten selskap).

## 10. Rollback

Rent additivt og uten importører: fjern `modules/expertise/`, alias-linjen `@jarvis/expertise` i `vitest.config.ts` og importøren `modules/expertise` i `pnpm-lock.yaml` (eller revert PR-en med en vanlig revert-commit). Ingenting annet i repoet, databasen eller driften berøres.
