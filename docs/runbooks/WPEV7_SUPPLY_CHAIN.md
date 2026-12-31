# WP-EV7: forsyningskjeden - SBOM, proveniens, installasjonsskript og risikoport (HF2 EV-7)

**Status 2026-12-31: BYGGET OG TESTET I SANDKASSEN. IKKE KJØRT I GITHUB ACTIONS, IKKE PÅ NAS-en. INGENTING ER `VERIFIED`.** Portene står i `config/ci/gates.json` og kjører lokalt med `pnpm ci:gates`; i Actions kjører de først når eieren tar CI-forslaget i bruk og slår Actions på (`BLOCKED_EXTERNAL`).
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør eller SaaS. Generatorene og portene eies av repoet og har ingen avhengigheter; npm-registeret leses bak en adapter (`RegistrySource`); GitHub Actions og CodeQL er utskiftbare utførere (D-64).
Migrasjon: ingen. Tabeller: ingen. HTTP-ruter: ingen. Nye avhengigheter: ingen. Kjøretidsflagg: ingen.

## 1. Oversikt

| Punkt (HF2 EV-7) | Status | Kode | Test |
|---|---|---|---|
| Avhengighetskontroll: lockfil, workspace, `.npmrc`, byggfiler, tillatelseslisten | `BUILT` (port; `NOT VERIFIED` i Actions) | `ops/evolution/{dependency-check,supply-files,build-files}.ts` | `ops/evolution/test/`, `ops/ci/test/dependency-gate.test.mjs` |
| SBOM | `BUILT` (port `sbom` og kommando) | `ops/supply/sbom.ts` | `ops/supply/test/sbom.test.mjs` |
| Installasjonsskript: tillatelsesliste før `pnpm -r rebuild` | `BUILT` (port `install-scripts`) | `ops/supply/install-scripts.ts`, `config/ci/install-scripts.json` | `ops/supply/test/install-scripts.test.mjs` |
| Risikoport for nye pakker og versjoner | `BUILT` (port `supply-risk`); oppslag mot registeret fra CI er `NOT VERIFIED` | `ops/supply/{risk,registry-fetch}.ts` | `ops/supply/test/risk.test.mjs` (falsk kilde, ingen nettverk) |
| Proveniens | `PARTIAL`: kommandoen finnes; ingen bygge-, release- eller utrullingssteg kaller den, og eieren har ikke laget en signeringsnøkkel | `ops/supply/provenance.ts` | `ops/supply/test/provenance.test.mjs` |
| Statisk analyse (CodeQL) | `PARTIAL`: forslagsfil, `NOT VERIFIED` | `ops/ci/codeql.yml.proposed` | `ops/ci/test/codeql-proposal.test.mjs` |
| Hemmelighetsskanning av hele historikken (gitleaks) | fra før (port `gitleaks`); Actions av: `BLOCKED_EXTERNAL` | `config/ci/gates.json` | `ops/ci/test/` |
| Push-protection | eierens innstilling i GitHub; `NOT VERIFIED` | - | - |
| Dependabot | `DEFERRED` (eierens valg; bare til oppdagelse) | - | - |
| Periodisk gjennomgang av råd for pakker som ALLEREDE er i lockfilen | `DEFERRED` (porten sjekker bare nye versjoner) | - | - |

**Kobling:** portene `install-scripts`, `supply-risk` og `sbom` står i `config/ci/gates.json` og er kjørt gjennom selve portkjøreren mot et syntetisk repo (`ops/ci/test/supply-gates.test.mjs`): grønt rent repo, rødt ved hvert brudd. `supply-risk` er der prøvd uten registeroppslag (ingen nettverk i tester).

## 2. Kommandoer

Alle kjøres fra repo-roten med Node 22, uten installasjon av noe nytt:

```
node --experimental-transform-types ops/supply/sbom.ts generate            # dist/supply/sbom.cdx.json (--out <fil>|-)
node --experimental-transform-types ops/supply/sbom.ts check               # porten: bygg SBOM-en og rapporter funn
node --experimental-transform-types ops/supply/sbom.ts verify --sbom <fil> # tukling eller foreldet fil gir exit 1
node --experimental-transform-types ops/supply/install-scripts.ts          # krever installerte node_modules
node --experimental-transform-types ops/supply/risk.ts --base origin/main --fetch
node --experimental-transform-types ops/supply/provenance.ts record --key <privat.pem> --image api=sha256:<hex>
node --experimental-transform-types ops/supply/provenance.ts verify --public-key <offentlig.pem> --current --expect-head <hex>
```

Exit-koder overalt: `0` i orden, `1` funn eller avvik, `2` kan ikke kjøre (feil bruk, uleselig inndata). Kan en port ikke lese det den skal, er den aldri grønn.

## 3. SBOM

CycloneDX 1.5 (JSON): pnpm-lockfilen (med avhengighetsgraf og om pakken bare brukes i utvikling), jobb-imagets npm-lockfil, containerbildene i Dockerfiler og compose-filer, og nedlastingene i `config/ci/unverified-downloads.json`. Deterministisk (ingen tidsstempel; serienummeret er avledet av innholdet), så `verify` sammenligner bit for bit.
**Ikke med:** OS-pakker i basebildene (apt/apk), modellvekter og annet som hentes ved kjøring.
Porten `sbom` er rød ved: en lockfil-oppføring som ikke er en vanlig registerpakke med integritet, to lockfiler med ulik integritet for samme versjon, et basebilde uten `@sha256` eller en bildereferanse med variabel, og en importør uten `package.json`.

## 4. Installasjonsskript

`pnpm install --ignore-scripts` installerer uten å kjøre noe. Porten leser så de installerte pakkene (`preinstall`/`install`/`postinstall` og `binding.gyp`) og krever at hver pakke med skript står i `config/ci/install-scripts.json` med nøyaktig versjon, de samme krokene og en begrunnelse. Først deretter kjører `pnpm -r rebuild`.

- Ny oppføring: kjør porten, les hva pakken faktisk kjører, og legg til oppføringen i samme endring som avhengigheten. `dependency-check` merker en oppføring for en pakke som ikke fantes i basens lockfiler som eierens vurdering.
- Koder: `script_not_allowed`, `script_hooks_changed`, `not_inspected` (pakken for denne plattformen er ikke installert), `allowlist_stale`, `unreadable_manifest`.
- **Grenser:** pakker for andre plattformer inspiseres ikke her; innebygde (`bundled`) avhengigheter og skript i repoets egne pakker dekkes ikke.
- **`PARTIAL`:** Docker-byggene kjører fortsatt `pnpm install --prod` med skript. Forslag (ikke gjennomført, siden det endrer bygget): installer med `--ignore-scripts` i Dockerfilene og bygg bare de tillatte, eller sett `pnpm.onlyBuiltDependencies` (som selv er en avhengighetsendring og vurderes slik). En senere oppgradering til pnpm 10 gir et lag til, siden pnpm 10 ikke kjører avhengighetsskript uten en slik liste.

## 5. Risikoporten for nye pakker

For hver `pakke@versjon` som er ny i lockfilene (pnpm og npm) mellom base og head slås registeret opp. Uten nye pakker slås ingenting opp.

| Alvor | Koder |
|---|---|
| Avvist | `integrity_changed`, `registry_not_found`, `integrity_mismatch`, `tarball_host_unexpected` |
| Eierens vurdering | `registry_data_unavailable`, `registry_integrity_missing`, `integrity_unverifiable`, `publish_time_unknown`, `version_too_new` (< 7 dager), `package_too_new` (< 30 dager), `install_script`, `deprecated`, `publisher_changed`, `provenance_lost`, `possible_typosquat`, `not_registry_entry`, `advisory_data_unavailable`, `advisory_unverified` |

- **Fail closed:** uten kilde, ved nettverksfeil eller ved uventet svar er pakken ukjent, og porten er rød. Aldersgrensene 7 og 30 dager er et policyvalg eieren kan endre.
- **Ingen unntaksliste:** et funn gjør porten rød, akkurat som eierfunn i `dependency-check`. Eieren avgjør ved merge. En gjennomgått godkjenningsliste kan legges til senere (`DEFERRED`).
- **Råd er ubekreftet** til primærkilden er kontrollert. Porten godkjenner ingenting: enhver avhengighetsendring er fortsatt klasse E2.
- **Uten nett:** `--snapshot <fil>` (`ci-registry-snapshot/v1`). Bak en proxy må `NODE_USE_ENV_PROXY=1` settes for `--fetch`.

**Nettklienten (trusselvurdering).** `ops/supply/registry-fetch.ts` er den eneste nettklienten: kun `https://registry.npmjs.org`, ingen verdi fra `.npmrc` eller en lockfil styrer verten, ingen omdirigering, ingen legitimasjon, 30 s tidsavbrudd og 64 MiB tak. Det som sendes, er navnet (og for råd: versjonen) på de NYE pakkene, aldri hele lockfilen. Alt svaret inneholder er ubetrodd data: bare typede felt leses, og fri tekst, e-postadresser og ikke-semver-«versjoner» skrives aldri ut. Et privat pakkenavn ville bli sendt til det offentlige registeret; repoet har ingen private registerpakker i dag, og et endret register-oppsett fanges av `dependency-check`.

## 6. Byggfilene i `dependency-check`

Dockerfiler, compose, skall-skript, arbeidsflyter (også `*.yml.proposed` og `*.job.yml`), env-filer, `package.json`, Makefiler og systemd-enheter sammenlignes mot basen; bare NYE treff blir funn, og linjens innhold skrives aldri ut.
`build_registry_override` (register eller speil overstyrt), `build_registry_credential` (avvist: innebygd legitimasjon), `build_tls_disabled`, `build_unpinned_install`, `build_unpinned_action`, `build_unpinned_image`, og `build_image_changed` (opplysning). Kjente, taggpinnede handlinger i den levende `ci.yml` er ikke nye og gir derfor ingen funn.
**Grense:** mønsterbasert; en installasjon kan skrives på måter søket ikke ser.

## 7. Proveniens

`record` skriver SBOM-en og legger til en oppføring i ledgeren `dist/supply/provenance.jsonl`: et in-toto-utsagn (SLSA provenance v1-form; **ingen SLSA-nivåpåstand**) i en DSSE-konvolutt, i en hash-kjede. Subjekt: SBOM-en, evt. `--image navn=sha256:…` og `--artifact <fil>`. Materialer: kildens commit og tre, lockfiler, Dockerfiler, compose-filer og basebildene.

- Lag nøkkelpar på en offline maskin, utenfor enhver git-arbeidskopi: `node ops/security/sign-constitution.mjs keygen <privat.pem> <offentlig.pem>`. Verktøyet nekter en privatnøkkel inne i et repo, og det gjør `record` også.
- `verify --public-key` krever en gyldig signatur på HVER oppføring (`--allow-unsigned` er et uttrykkelig unntak). Uten nøkkel kontrolleres bare kjeden, og utskriften sier det.
- **Lagre hodet utenfor ledgeren.** Kjeden oppdager endring, omordning og fjerning i midten; en avkortet hale eller en helt ny kjede oppdages bare med `--expect-head` (eller signaturen).
- `dist/` er byggeutdata. For releaser: bruk `--ledger` med en plass utenfor arbeidskopien.
- Tidsstempelet kommer fra den lokale klokken.

## 8. CI

Rekkefølgen i byggjobben: `dependency-check` (rett etter utsjekkingen) → installasjon uten skript og pnpmfile → `install-scripts` → `supply-risk` (kun pull_request) → `sbom` → `pnpm -r rebuild` → de øvrige portene. Kontraktvakten krever rekkefølgen (`pre_rebuild_order`), og portene kan ikke laste noe fra `node_modules` (`gate-isolation.test.mjs`). Forslaget er regenerert (`node ops/ci/propose-ci.mjs --check` → `current`); den levende `.github/workflows/ci.yml` er uendret.

**Beskyttelsesnivå (`PARTIAL`):** `config/ci/` (tillatelseslisten) samt `ops/ci/` og `ops/evolution/` er E3 (motoren kan aldri endre dem). `ops/supply/` er i dag bare E2 (krever eierens godkjenning). Forslag: legg katalogen inn i konstitusjonens E3-liste før eieren signerer den; det endrer konstitusjonen og er derfor ikke gjort i denne pakken.

**CodeQL:** to veier, begge `NOT VERIFIED`: «default setup» i repo-innstillingene (ingen fil), eller kopier `ops/ci/codeql.yml.proposed` til `.github/workflows/codeql.yml` i en endring som også oppdaterer `.github`-vakten i `ops/ci/lib/workflow.mjs` (`githubTreeProblems`), som i dag bare tillater `ci.yml` og `CODEOWNERS`.

**Bekreftet mot dokumentasjonen (lest 2026-12-31; aldri det samme som `VERIFIED`):**

- <https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning>: «Code scanning is available for the following repository types: Public repositories on GitHub.com»
- <https://docs.github.com/en/billing/concepts/product-billing/github-actions>: «The use of standard GitHub-hosted runners is free: In public repositories»
- <https://docs.github.com/en/code-security/secret-scanning/introduction/about-push-protection> (om push-protection for brukere): «Is enabled by default Stops you from pushing secrets to public repositories on GitHub»

Alt annet om GitHubs oppførsel her er `NOT VERIFIED`.

## 9. Eierens steg

1. Slå på Actions og ta `ops/ci/ci.yml.proposed` i bruk (se `WPOPS2B_CI_GATES.md`).
2. Velg CodeQL-vei (§8).
3. Slå på push-protection for repoet (Settings → Code security), hvis planen din har den.
4. Lag signeringsnøkkelen (§7) og bestem når releaser skal få en proveniens-oppføring.
5. Gå gjennom `config/ci/install-scripts.json`.
6. Planlegg oppgradering av versjoner med kjente råd som egen pakke (klasse E2). En engangskontroll mot registerets rådata 2026-12-31 viste ubekreftede råd for noen låste versjoner; oversikten ligger i pakkerapporten, ikke her.
7. Valgfritt: Dependabot til oppdagelse (hver endring er uansett E2).

## 10. Når en port er rød

| Port | Gjør dette |
|---|---|
| `install-scripts` | Les skriptet. Ønsket: legg til oppføringen i `config/ci/install-scripts.json`. Uventet: fjern eller bytt pakken. |
| `supply-risk` | Sjekk pakken mot primærkilden. Vent, velg en annen versjon, eller godta funnet bevisst ved merge. `integrity_*` og `registry_not_found`: stopp og undersøk. |
| `sbom` | Rett kilden (register, integritet, bildepinning); porten har ingen unntak. |
| `dependency-check` | Se funnkoden; `rejected` kan ikke godkjennes uten å endre innholdet. |
