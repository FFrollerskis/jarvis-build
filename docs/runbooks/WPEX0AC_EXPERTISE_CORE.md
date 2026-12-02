# WP-EX0a/EX0c: ekspertkjernen `modules/expertise` (HF4 EX-0, rent bibliotek)

**Status (2026-12-01, etter fiks-runde 1): `BUILT_UNWIRED` for K1-K10 og `PARTIAL` for K11-K17 (se tabellen). Rent bibliotek: ingen DB, ingen runtime-kobling, ingen modellkall, ingen flagg, ingen migrasjoner. `DORMANT`: ingen modul eller app importerer pakken ennå. `NOT VERIFIED` mot ekte data og NAS. INGENTING er `VERIFIED`.**
Beslutninger: designvalgene i §7 føres i beslutningsloggen av lead; denne grenen rører ikke `DECISIONS_AND_ASSUMPTIONS.md`, `OPEN_QUESTIONS.md`, `FINDINGS_LEDGER.md`, `PROJECT_STATUS.md`, `CLOSURE_MATRIX_HF1_HF2.md`, `OWNER_ACTIONS_HF1_HF2.md`, `CLAUDE.md` eller `CANONICAL_SPEC.md`.
Branch `claude/wp-ex0ac-expertise-core`. `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør, SaaS eller rammeverk (kun `zod`, som repoet allerede bruker, og `node:crypto`). Eneste endringer utenfor pakken: én alias-linje i rotens `vitest.config.ts` (`@jarvis/expertise`) og importøren i `pnpm-lock.yaml`.

## 1. Hva er bygget

`BUILT_UNWIRED` = bygget og testet, men ingen importør. `PARTIAL` = den rene delen er bygget her; planen legger resten (kobling, lagring, utførelse) i en senere pakke som er nevnt i kolonnen. Linjenumre er per 2026-12-01 (etter fiks-runde 1).

| Krav | Status | Kode (`modules/expertise/src/`) | Test (`modules/expertise/test/`) |
|---|---|---|---|
| K1 Pakkeskjema, `.strict()` overalt, ingen autoritetsnøkler (X16, X57, N08) | `BUILT_UNWIRED` | `pack-schema.ts`, `authority-keys.ts:48` (`findAuthorityKeys`, fail-closed ved dybde og sykel, sanitert sti), `primitives.ts:168` (`locatorIssue`) | `pack-schema`, `authority-keys`, `guards-schema` |
| K2 Uforanderlig versjons-ID, innholdshash (X16) | `BUILT_UNWIRED` | `canonical.ts:89` (`canonicalJson`), `:110` (`versionIdOf`), `:118` (`canonicalPackJson`) | `canonical` (inkl. gylden vektor) |
| K3 Fire lag skilt (X08) | `BUILT_UNWIRED` (forsvarslinje, se §4) | `layers.ts:129` (`tagLayer`), `:160` (`crossLayer`), `:184` (`composeContext`), `:68` (`containsPackContent`) | `layers`, `layers-fix1` |
| K4 Claim-proveniens og taint-algebra (X34) | `BUILT_UNWIRED` | `evidence.ts:90` (`combineTaint`), `:119` (`ceilingOfTaint`), `scope.ts`, `provenance.ts:70` (`analyzeProvenance`), `:168` (`deriveMaxPackScope`), `:251` (`audienceViolations`), `:233` (`itemScopeBelowAudience`), `:297` (`deriveClaim`) | `taint-algebra`, `scope-lattice`, `provenance` |
| K5 Global publiseringsport (X35, T09) | `BUILT_UNWIRED` | `publication-gate.ts:109` (`evaluatePublication`), `:181` (`evaluateGlobalPublication`) | `publication-gate`, `rights-gate-fix1` |
| K6 Rettighetsalgebra og rettighetsfiltrert eksport (X23, T10) | `BUILT_UNWIRED` | `rights.ts:124` (`evaluateSourceRights`), `:166`, `:181`, `export-filter.ts:44` (`filterPackByRights`), `:150` (`findExportLeaks`) | `rights`, `export-filter`, `rights-gate-fix1` (inkl. differensialtest port mot eksportfilter) |
| K7 Verktøykrav-validator mot injisert katalog (X20) | `BUILT_UNWIRED` | `tool-requirements.ts:117` (`validateToolRequirements`) | `tool-requirements` |
| K8 Injeksjons-kompilerport (X17) | `BUILT_UNWIRED` | `injection-port.ts:163` (`scanForInjection`), `:202` (`neutralizeText`), `:234` (`quarantineRawText`), `:274` (`findVerbatimSourceText`), `compile-gate.ts:68` (`compileDraftPack`) | `injection-port`, `injection-fix1`, `compile-gate` |
| K9 Generert scope-/rettighetssuite (X42) | `BUILT_UNWIRED` (kjørt mot fixturer; ekte data er EX5) | `scope-rights-suite.ts:174` (`buildScopeRightsSuite`), `:179` (`planScopeRightsSuite`, med `sampled/total`), `:650` (`runScopeRightsSuite`) | `scope-rights-suite` (inkl. ødelagte subjekter som MÅ feile, eksakt case-id) |
| K10 Tripwires og CI-vakter (X01, X57, N01-N08) | `BUILT_UNWIRED` (vaktene kjører i pakkens egen testmappe) | (ingen kildekode; analysatorene ligger i `test/guard-lib.ts`) | `guards-imports`, `guards-repo`, `guards-schema`, `guards-frozen`, `public-surface` |
| K11 Expert Router (X10, X33) | `PARTIAL` (ren funksjon her; kobling er EX1) | `router.ts:244` (`routeExperts`), `:200` (`jurisdictionCovers`) | `router`, `ex0c-fix1` |
| K12 Freshness-tilstandsmaskin (X45) | `PARTIAL` (tilstand og policy; monitoren eies av EV-10/EV-19, EX7) | `freshness.ts:51` (`transitionFreshness`), `:99`, `:146` (`freshnessUsePolicy`), `:172` | `freshness`, `ex0c-fix1` |
| K13 Recall-planlegger (X51) | `PARTIAL` (plan som data; utførelsen er EX8) | `recall.ts:144` (`planRecall`), `:256` (`evaluateRecallClosure`) | `recall`, `ex0c-fix1` |
| K14 Eval-publiseringsport (X41, T11, T12) | `PARTIAL` (nødvendig, ikke tilstrekkelig: eierens godkjenning gjenstår; EX5 leverer dossieret) | `eval-gate.ts:377` (`evaluateEvalPublication`), `:188` (`isIndependentGrader`), `:220` (`assertSuiteNotEasier`), `:292` (`strengthenPolicy`) | `eval-gate` |
| K15 Cache-nøkkelregler (X31) | `PARTIAL` (regler; selve cachen er EX1/EX8) | `cache-key.ts:67` (`buildExpertCacheKey`), `:95` (`resolveCacheHit`) | `cache-key`, `ex0c-fix1` |
| K16 Finansieringsvalidator (X27, T15, D-EX-10) | `PARTIAL` (ren validator; jobbstart og Authority Plane-kobling er EX3) | `funding.ts:130` (`evaluateJobFunding`), `:93` (`requireValidatedFunding`), `:102` (`assertFundingMatches`) | `funding`, `ex0c-fix1` |
| K17 Avhengighetskontrakt (X02, D-EX-11) | `PARTIAL` (maskinlesbar kontrakt; ingen kobling til HF6-indeksen) | `dependency-contract.ts:131` (`evaluatePhaseGate`, iterativ) | `dependency-contract`, `ex0c-fix1` |

Sum etter fiks-runde 1 (før runden: 24 testfiler og 735 tester): 31 testfiler, 940 tester (alle bestått), 23 filer i `src/` (5630 rader), 34 filer i `test/` (10927 rader, inkludert hjelpefilene `fixtures.ts`, `ast-helpers.ts` og `guard-lib.ts`). Antall tester per fil: `pnpm exec vitest run --maxWorkers=2 modules/expertise/test`.

## 2. Flagg, miljø, migrasjoner og drift: ingen

- Ingen miljøvariabler, ingen flagg, ingen migrasjoner, ingen compose-endringer, ingen nye tabeller. `JARVIS_*`-flaggene er uberørt.
- Ingen importør: `apps/*` og alle `modules/*` er uendret. Standard drift på NAS er byte-lik før og etter denne pakken. Vakten i `test/guards-repo.test.ts` sjekker det på ALLE pakkers kodefiler (`src`, `test`, skript; alle endelser inkludert `.cjs`/`.mjs`), også via relativ eller absolutt sti som lander i pakken.
- Pakken skriver aldri til disk, nettverk eller database og leser ingen klokke: tid kommer inn som `now` (ugyldig `now` kaster `RangeError("invalid_now")` i alle porter), referanser til organisasjoner kommer inn som opake MC-referanser, og katalogen over verktøy kommer inn som en injisert lese-port (`CapabilityCatalog`).
- Avhengigheter: `@jarvis/contracts` (kanonisk JSON, sensitivitet), `@jarvis/self-modification` (KUN `ingestRadarItem` og `sanitizeUntrustedText`, via `injection-port.ts`; `INJECTION_PATTERN_IDS` importeres IKKE), `zod`. Vaktene håndhever at alt `src/` importerer står i `dependencies` (D-423), at ingen leverandør-SDK importeres, at `src/` kun inneholder `.ts`, og at `modules/tool-gateway`, `modules/policy`, `modules/core` og alle andre pakker aldri importerer `@jarvis/expertise` (syklusvern). At pakken laster HELE self-modification-tønnen (ikke bare de to funksjonene) er `DEFERRED` (importgraf): forslag om subpath-eksport eller flytting av de rene radar-funksjonene.
- Den offentlige flaten er en eksplisitt liste i `src/index.ts` (386 navn), låst i `test/public-surface.test.ts`: en ny eksport må inn i både indeksen og listen.

## 3. Slik bruker senere pakker biblioteket

Alle porter er rene funksjoner som tar `now` og ukjent input. Etter fiks-runde 1 gjelder følgende (det var IKKE sant før): ugyldig `now` kaster `RangeError("invalid_now")` i hver port; ugyldig typet input avvises med en strukturert kode (`invalid_entry`, `invalid_input`, `invalid_parts`, `invalid_record`, `invalid_requirement`, `schema_invalid`, `dossier_invalid`) i stedet for å gi en beslutning; en ukjent risikoklasse behandles som høyeste risiko; en feilrapport ekkoer aldri rå nøkkeltekst (sanitert og kuttet til 40 tegn).

1. **Registeret (EX0b)** parser med `parseExpertPack`, beregner `versionIdOf`, lagrer `canonicalPackJson` (samme bytes som ble hashet), kjører `evaluatePublication` for målscopet og `evaluateEvalPublication` med eval-dossieret, og krever eierens godkjenning (porten sier aldri «publiser»). Registeret må levere `previous_accepted` per suite fra sin egen lagring, avvise en suite-versjon som går ned, og AUTENTISERE dossierfeltene (se §8). **Kompilering er obligatorisk før publisering, men det håndheves IKKE her**: ingen port i dette biblioteket kan vite at en pakke er kompilert (`DEFERRED` til EX0b, D-forslag: en `CompiledPack`-merking).
2. **Verktøy (EX1)** kaller `validateToolRequirements` med en katalog bygget av `catalogFromEntries`; resultatet gir ingen rettighet (Policy Gateway er alene autoritativ). Ruteren (`routeExperts`) og cache-reglene (`buildExpertCacheKey`, `resolveCacheHit`) leser en projeksjon fra registeret. **Katalogen MÅ være tenant-forhåndsfiltrert**: `rejected` lister `expert_id` og `version_id` for alle rader som ble gitt inn, også pakker kallerens organisasjon ikke eier (B-L7).
3. **Anskaffelse (EX3/EX4/EX5)** bygger utkast fra karantenekilder, kompilerer med `compileDraftPack` (setninger med injeksjonsmønstre fjernes, aldri escapes; skanningen ser også gjennom linjeskift og usynlige tegn mellom nøkkelord), validerer finansiering med `evaluateJobFunding` før Authority Plane (en `ValidatedFunding` er bundet til scopet den ble validert for; bruk `assertFundingMatches`), og leverer eval-dossier for `evaluateEvalPublication`. Suiten `planScopeRightsSuite`/`runScopeRightsSuite` kan kjøres mot den virkelige håndhevelsen via `SuiteOps`; en avkortet suite er ikke `ok` uten `accept_sampling`.
4. **Recall (EX8)** kaller `planRecall` og utfører handlingene i rekkefølge (blokker først), og lukker først når `evaluateRecallClosure` sier `can_close`. Manglende `recalled`-felt og en tom bruksledger er IKKE «ikke recalled»/«ingen bruk» (fail-closed).
5. **Fasestyring** bruker `evaluatePhaseGate(contracts, required, { now })` før en EX-fase starter.
6. **Validert finansiering** betyr konsistent (rett scope, rett betaler), ikke autorisert: Authority Plane avgjør.

## 4. Sikkerhetsflater (for reviewer)

| Flate | Hvor | Hva skal holde |
|---|---|---|
| Rettighetsalgebra, fail-closed | `rights.ts:124`, `:166`, `:181` | Kun eksplisitt `granted` slipper gjennom; utløpt lisens stenger alt (grensen er `>=`); forfalt gjennomgang stenger ny varig bruk, deling og eksport (ikke tilgang); `unknown` er aldri «ja»; ugyldig `now` kaster |
| Global-renhet og org-isolasjon | `publication-gate.ts:109`, `provenance.ts:251` (`audienceViolations`) og `:233` (`itemScopeBelowAudience`, delt av porten og eksporten), `evidence.ts:119` | Intern proveniens (også via avledning) gir aldri Global; opphav fra en annen organisasjon avvises; deklarert scope smalere enn publikum avvises/utelukkes (samme regel i port og eksport, differensialtestet mot 4000 tilfeldige pakker); taint slettes aldri av omskriving |
| Eksport er fravær, ikke maskering | `export-filter.ts:44`, `:150` | Det som ikke kan eksporteres (og alt som hviler på det, transitivt) er borte uten spor; lekkasjekontrollen er ikke vakuøs |
| Injeksjon er data, ikke instruksjon | `injection-port.ts:105` (`foldForScan`), `:89` (`stripInvisible`), `:202`, `compile-gate.ts:68` | Setninger med funn fjernes (fixpunkt, ellers avvist); skanningen kjøres på originalen, den foldede varianten og varianter der usynlige tegn og linjeskift er erstattet med mellomrom (nyttelast delt med linjeskift avvises); tag-tegn avviser feltet; felt over 20 000 tegn avvises FØR skanning; råtekst kan ikke hentes ut av karantenehåndtaket og kan ikke kopieres ordrett inn i en pakke; ukjent karantenehåndtak avvises |
| Ingen autoritet i en pakke | `authority-keys.ts:25`, `:48`, `pack-schema.ts` | Ingen `tools_granted`/`budget`/`credentials`/`authority`/`policy_override`-lignende nøkkel på noe nivå (også som beregnet nøkkel, camelCase og kebab-case); uskannbar struktur feiler lukket; funn viser kun sanitert nøkkeltekst |
| Pakkeinnhold blir aldri minne | `layers.ts:129`, `:68` | En pakke eller claim kan ikke merkes som memory/company_knowledge/current_context, heller ikke ved cast eller nøstet (ubegrenset dybde, JSON-tekst, Map/Set, prototypekjede). **Ærlig avgrensning:** lagskillet er en FORSVARSLINJE mot feil og ved et uhell, IKKE et bevis mot fiendtlig kode som kjører i samme prosess (en slik modul kan kalle `tagLayer` selv); medlemskapet (modul-privat `WeakSet`) gjør bare at en forfalsket eller deserialisert `{layer, value}` ikke regnes som et lag-element |
| Eval-port | `eval-gate.ts:377`, `:188`, `:220` | Risiko fra pakken; dossier bundet til versjon, suite-digest og resultatversjon; modell-grader uavhengig kun når provider, modell OG modellfamilie skiller seg fra alle byggermodeller (normalisert sammenligning, lukket ASCII-tegnsett, ukjent = ikke uavhengig); gulv for oppgaveterskel og antall oppgaver per art; et lettere tillegg er en svekkelse; policy kan kun strammes |
| Forseglet finansiering | `funding.ts:93`, `:102` | Kun `evaluateJobFunding` kan lage `ValidatedFunding` (bundet til scopet); ingen anonym delt kostnad |
| Recall og cache | `recall.ts:144`, `cache-key.ts:95` | Blokker før alt annet; recalled versjon gir aldri cache-treff; TTL har et tak |
| Frosne tabeller | `primitives.ts:115` (`deepFreeze`), `test/guards-frozen.test.ts` | Alle eksporterte tabeller, lister og regelsett er dypt frosset (en importør i samme prosess kan ikke tømme en sikkerhetskonstant); samme forbehold som over om fiendtlig kode |

## 5. Verifikasjon (kommandoer)

```
export HOME=/tmp/pg-home npm_config_manage_package_manager_versions=false PATH=/opt/node22/bin:$PATH NODE_OPTIONS=--max-old-space-size=2048
pnpm exec vitest run --maxWorkers=2 modules/expertise/test     # 31 filer, 940 tester (ingen DB: kan kjøres som root)
pnpm exec tsc --noEmit -p modules/expertise
pnpm exec eslint modules/expertise
pnpm -r --workspace-concurrency=2 run typecheck && pnpm lint && pnpm check:containment
```

Vaktene som kan påvirkes av en ny pakke og et nytt alias: `modules/core/test` (`d212-voice-gateway-compose-wiring`, `d240-db-bootstrap-compose-wiring`, `d339-browser-gateway-compose-wiring`, `d396-fake-export-guard`, `d398-doc-banners`, `d398-vacuous-test-guard`, `d420-processing-inventory`, `d423`-vaktene, `wpj-closure-matrix`, `wpsec2-*`), `packages/contracts/test` (`d423-runtime-deps-guard`, `env-drift`) og `pnpm check:schema-classes --static`. Resultatene fra siste kjøring står i sluttrapporten (`/tmp/lead/EX0ac-fix1-report.md`). De 6 DB-testene i `remediation-2-compose-isolation` kan ikke kjøres som root i sandkassen (`initdb` nektes) og er `NOT RUN` her.

## 6. Mutasjonstesting

Første runde (før fiks-runden): 153 mutanter mot `src/`, 152 drept og 1 ekvivalent (`-0` til `0` i `canonical.ts`: `JSON.stringify(-0)` gir allerede `"0"`). Fiks-runde 1 la til 276 nye mutanter, 269 drept og 7 forklart: 86 vaktmutanter (portert fra reviewernes T01-T53 og W05-W29, pluss egne; de 26 gamle overleverne er drept bortsett fra `credential_pool` uten ekspert-ord, som er utenfor vaktens omfang, og en ugyldig portering), 49 mot eval-porten (gulv, uavhengighet, `now`), 22 mot K9-suiten, 24 mot feilrapport-sanitering, 8 mot flate-låsen, 6 typemutanter mot lag-separasjonen og 81 genererte posisjonsmutanter over de endrede linjene (63 drept først, 12 av de 17 overlevende drept av nye tester, 1 lukket med en kodeendring, 5 ekvivalente: tre frosne modulprivate konstanter som ingen kan nå utenfra, `?? -1` til `?? -2`, og `&&` til `||` i JSON-dekodingen etter endringen). Hver mutant er anvendt alene, og filen gjenopprettes byte-likt (verifisert med hash) etter hver mutant; driveren avbryter hvis grunnlinjen ikke er grønn. Drivere, mutantlister og resultater ligger utenfor repoet (`/tmp/pg-home/ex0ac-fix1-notes/scripts`); sluttrapporten har tallene.

## 7. Designvalg som er bygget inn (forslag til beslutningsloggen)

1. **Taint er en mengde-etikett** (klasser, opphav, rettighetsgrenser, begrensninger); kombinasjon er union (kommutativ, assosiativ, idempotent, monoton). Pakkens scope utledes av taint-grensen, aldri av hva forfatteren kaller den.
2. **Scope-gitter** med `business_unit` og `restricted` usammenlignbare (meet = `private`) og grensen `none` («kan ikke lagres varig»).
3. **Rettigheter**: fem separate rettigheter per kilde; `unknown` og `denied` stenger; eksport er en egen rett; forfalt gjennomgang er strengere enn tilgang.
4. **Versjons-ID** `exv1_` + SHA-256 over domeneprefiks + kanonisk JSON av skjema-parset pakke (NFC, sorterte nøkler, trygge heltall, `-0` til `0`). Evals i pakken er kun suite-referanser (id, versjon, digest, art); resultater ligger utenfor hashen og peker på versjons-ID.
5. **Grader-uavhengighet** sammenlignes normalisert (NFKC, små bokstaver, uten format-tegn og mellomrom) på provider, modell OG modellfamilie (uten versjonstall, med slektskap når den ene nøkkelen inneholder den andre, minst tre tegn) mot alle byggermodeller; ukjent og ikke-ASCII er ikke uavhengig; modellnavn har et lukket ASCII-tegnsett; en tom byggerliste er `builder_unknown`. Høy risiko krever i tillegg holdouts (minst 5 forankrede, holdt utenfor bygging, attestert av en annen enn byggeren), menneskelig review (initial og periodisk, 180 dager), suite-review og «ikke lettere»-kontroll. Middels risiko krever uavhengig grading av domene- og faktasuiter.
6. **Freshness**: startilstand `unknown`; `monitor_recovered` gir `unknown`, ikke `fresh`; `recalled` er terminal; høy risiko blokkeres når tilstanden ikke er `fresh`; lavere risiko brukes med synlig degradert konfidens. Feltet `policy.not_blocked` er aldri en tillatelse.
7. **Router**: ren og deterministisk; avvisninger har prioriterte årsakskoder; scope er sammenligning av opake MC-referanser (ingen ACL); en høyrisiko-oppgave krever eksplisitt jurisdiksjonsdekning (`GLOBAL` er ikke nok); freshness vurderes mot den strengeste av oppgavens og pakkens risiko; ukjent risikoklasse er høyeste risiko; ugyldig rad avvises (`invalid_entry`).
8. **Cache-nøkkel**: SHA-256 over kanonisk JSON av versjon, sensitivitet, scope, org, skive og kombinasjonsstatus, med domeneprefiks; en org som ikke eier scopet kan ikke få nøkkel; TTL har et tak (ett år).
9. **Recall**: planen er data med stabile idempotensnøkler; impact = risiko x type x handlingsklasse x bindende x bruk etter recall; lukking krever evidens for review, erstatning/tilbakerulling og varsler.
10. **Finansiering**: Global gir platform, Empire gir empire med enten sponsor eller godkjent fordeling (10 000 basispoeng), selskapsscope gir company; plattformens betaler er en `operator:`-referanse; en privat pakke uten selskap har ingen betaler og blokkeres; en `ValidatedFunding` er bundet til scopet den ble validert for.
11. **Avhengighetskontrakt**: transitiv, sykler og duplikater avvises, endret etter verifisering og versjon utenfor intervall krever re-estimering; reservemodus oppgis per blokkert avhengighet (strengeste rekkefølge ved flere).
12. **Injeksjonsport**: tynn adapter over radar-sonen (ingen kopi av mønstrene) pluss egen Unicode-herding (NFKC, usynlige tegn, homoglyfer, strukturelle markører, flatede varianter for linjeskift); setningsvis fjerning med fixpunkt; råtekst i karantene bak et håndtak uten uthenting.
13. **Lag**: `LayerItem` er merkevare-typet og sjekket i kjøretiden (utstedt-medlemskap); pakkeinnhold kan kun være `expertise`.
14. **Eval-gulv** (fiks-runde 1): oppgaveterskel minst 1 for injeksjon og scope, minst 0.5 ellers; minst 3 oppgaver for injeksjon og scope, 5 for domene og fakta, 1 for holdout; et tillegg med lavere terskel enn forrige laveste er en svekkelse (`easier_task_added`). Tallene er standardverdier, ikke planfakta.
15. **Utvalg i K9** (fiks-runde 1): en avkortet suite er `incomplete` (ikke `ok`) med mindre kalleren godtar utvalget eksplisitt; interne kilder samples først; `coverage_gaps` betyr «ingenting å teste i kategorien», ikke feil.
16. **Feilrapporter** (fiks-runde 1): nøkler fra ubetrodd innhold ekkoes kun sanitert (lukket tegnsett) og kuttet til 40 tegn; zod-meldinger ekkoer ikke mottatt enum-verdi eller rå ukjent nøkkel.
17. **Eksplisitt offentlig flate** (fiks-runde 1): `index.ts` har en eksplisitt liste (ikke `export *`), låst i en test.

## 8. Kjente begrensninger, tillitsforutsetninger og `NOT VERIFIED`

- Proveniens beregnes fra den DEKLARERTE avledningsgrafen. Omskriving uten en deklarert `derived_from`-kant kan biblioteket ikke oppdage; kompilerporten og EX5 må bygge grafen fra kildene. `analyzeProvenance` på en pakke som ikke er validert gir ren (CLEAN) for en ukjent kilde-referanse: forutsetningen er at kalleren har kjørt `parseExpertPack` først. Avledningskjeden for 5000 claims er O(n^2); grensen er skjemaets 5000.
- Injeksjonsskanningen er regelbasert (radar-mønstre pluss strukturelle markører): én forsvarslinje. Modellbasert skanning og eval-suiter er EX4/EX5. Bredere mønstre kan nøytralisere en legitim setning; det rapporteres i kompileringsrapporten.
- Homoglyftabellen er best effort, ikke en komplett confusables-tabell. Modellnavn utenfor ASCII avvises i dossier-skjemaet (en legitim leverandør med et ikke-latinsk navn må translittereres).
- Medlemskap og organisasjonstilhørighet avgjøres av MC; biblioteket sammenligner kun opake referanser.
- **Uautentiserte dossierfelt (B-L6, `DEFERRED` til EX0b/EX1):** `reviewer_ref`, `attested_by_ref`, `author_ref`, `seen_task_ids` og `human_author_refs` i eval-dossieret er selvrapportert; det finnes ingen grader-identitet i resultatene. Biblioteket sammenligner referansene, men registeret MÅ autentisere dem mot MC. Å endre `evals`-skjemaet i pakken endrer versjons-ID-vektorene, derfor er det ikke gjort her.
- **`previous_accepted` er selvrapportert uten digest-kjede (B-L5, `DEFERRED` til EX0b):** en forfalsket svakere «forrige godkjente» skjuler en svekkelse, og en ny v1-suite kan gjenbruke en suite-id uten sammenligning. Registeret eier sannheten, må levere definisjonen fra egen lagring og avvise tilbakeføring av suite-versjon. D-forslag: registeret lagrer suite-digest-kjeden.
- Tallene (minst 5 holdouts, passrater, oppgavegulv, 180 dagers review, konfidensmultiplikatorer, impact-vekter, TTL-tak på ett år, `max_packs`-klamping, rekkefølgen på reservemodus) er foreslåtte standarder, ikke planfakta; kallere kan kun stramme dem inn. Tabell-mot-snapshot-avviket `unknown` + `source_changed` er bevisst konservativt.
- `versionIdOf` kaster `CanonicalizationError` (ikke `ZodError`) for en pakke som ikke lar seg kanonisere. `PACK_HASH_DOMAIN` gjenbrukes for suite-digest, atskilt med et eget undermerke (`suite-definition`).
- Lagskillet og de frosne tabellene beskytter mot feil og ved et uhell, ikke mot fiendtlig kode i samme prosess (se §4).
- `findVerbatimSourceText` leser ikke tekst dypere enn 64 nivåer; `compileDraftPack` avviser slik struktur først (`structure_depth_exceeded`), så en direkte kaller av funksjonen må selv avvise dypere struktur. Tilsvarende er dybdegrensen i kompilerportens egen rensing et duplikat av forfatternøkkelskanningen (kan ikke nås).
- Alt er kjørt mot fixturer. `NOT VERIFIED`: ekte data, ekte modeller, ekte registre, ytelse under last. Ingen NAS-trinn finnes for denne pakken.

## 9. Eierhandlinger

Ingen. Ingen NAS-trinn, ingen credentials, ingen flagg å slå på. Eieren må beslutte spørsmålene som føres som Q-forslag i sluttrapporten (blant annet hvor publiseringsgodkjenningen bor, fagpersonkrav for juridisk og medisinsk, og hvem som betaler for en privat pakke uten selskap).

## 10. Rollback

Rent additivt og uten importører: fjern `modules/expertise/`, alias-linjen `@jarvis/expertise` i `vitest.config.ts` og importøren `modules/expertise` i `pnpm-lock.yaml` (eller revert PR-en med en vanlig revert-commit). Ingenting annet i repoet, databasen eller driften berøres.
