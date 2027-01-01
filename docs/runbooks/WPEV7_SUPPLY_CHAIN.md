# WP-EV7: forsyningskjeden - SBOM, proveniens, installasjonsskript og risikoport (HF2 EV-7)

**Status 2026-12-31: BYGGET OG TESTET I SANDKASSEN. IKKE KJØRT I GITHUB ACTIONS, IKKE PÅ NAS-en. INGENTING ER `VERIFIED`.** Portene står i `config/ci/gates.json` og kjører lokalt med `pnpm ci:gates`; i Actions kjører de først når eieren tar CI-forslaget i bruk og slår Actions på (`BLOCKED_EXTERNAL`).
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør eller SaaS. Generatorene og portene eies av repoet og har ingen avhengigheter; npm-registeret leses bak en adapter (`RegistrySource`); GitHub Actions og CodeQL er utskiftbare utførere (D-64).
Migrasjon: ingen. Tabeller: ingen. HTTP-ruter: ingen. Nye avhengigheter: ingen. Kjøretidsflagg: ingen.

## 1. Oversikt

| Punkt (HF2 EV-7) | Status | Kode | Test |
|---|---|---|---|
| Avhengighetskontroll: lockfil, workspace, `.npmrc`, byggfiler, tillatelseslisten | `BUILT` (port; `NOT VERIFIED` i Actions) | `ops/evolution/{dependency-check,supply-files,build-files}.ts` | `ops/evolution/test/`, `ops/ci/test/dependency-gate.test.mjs` |
| SBOM | `BUILT` (port `sbom` og kommando). SBOM for release eller produksjonsimage: `PARTIAL` (ingen bygge-, release- eller utrullingssteg genererer eller lagrer den; `sbom check` skriver ingen fil) | `ops/supply/sbom.ts` | `ops/supply/test/sbom.test.mjs` |
| Installasjonsskript: tillatelsesliste før `pnpm -r rebuild` | `BUILT` (port `install-scripts`); Docker-byggene `PARTIAL` (§4) | `ops/supply/install-scripts.ts`, `config/ci/install-scripts.json` | `ops/supply/test/install-scripts.test.mjs` |
| Risikoport for nye pakker og versjoner | `BUILT` (port `supply-risk`); oppslag mot registeret fra CI er `NOT VERIFIED` | `ops/supply/{risk,registry-fetch}.ts` | `ops/supply/test/risk.test.mjs` (falsk kilde, ingen nettverk) |
| Proveniens | `PARTIAL`: kommandoen finnes; ingen bygge-, release- eller utrullingssteg kaller den, og eieren har ikke laget en signeringsnøkkel | `ops/supply/provenance.ts` | `ops/supply/test/provenance.test.mjs` |
| Statisk analyse (CodeQL) | `PARTIAL`: forslagsfil, `NOT VERIFIED` | `ops/ci/codeql.yml.proposed` | `ops/ci/test/codeql-proposal.test.mjs` |
| Hemmelighetsskanning av hele historikken (gitleaks) | fra før (port `gitleaks`); Actions av: `BLOCKED_EXTERNAL` | `config/ci/gates.json` | `ops/ci/test/` |
| Push-protection | eierens innstilling i GitHub; `NOT VERIFIED` | - | - |
| Dependabot | `DEFERRED` (eierens valg; bare til oppdagelse) | - | - |
| Periodisk gjennomgang av råd for pakker som ALLEREDE er i lockfilen | `DEFERRED` (porten sjekker bare nye versjoner) | - | - |

**Kobling:** portene `install-scripts`, `supply-risk` og `sbom` står i `config/ci/gates.json` og er kjørt gjennom selve portkjøreren mot et syntetisk repo (`ops/ci/test/supply-gates.test.mjs`): grønt på rent repo og rødt på ETT brudd per port (tre til sammen). Registerreglene er ikke kjørt gjennom portkjøreren: `supply-risk` kjører der med `--fetch`, og testen bruker derfor bare byttet integritet, uten oppslag.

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

Exit-koder overalt: `0` i orden, `1` funn eller avvik, `2` kan ikke kjøre (feil bruk, uleselig inndata). Kan en port ikke lese det den skal, er den aldri grønn. Sporede filer som er slettet uten å være staget hoppes over (lockfil, manifest og tillatelseslisten er fortsatt påkrevd). Legitimasjon i en URL (userinfo, også i pnpms mappenavn, og kjente hemmelige spørringsparametre) sensureres i utskrift og SBOM.

## 3. SBOM

CycloneDX 1.5 (JSON): pnpm-lockfilen (med avhengighetsgraf og om pakken bare brukes i utvikling), jobb-imagets npm-lockfil, containerbildene i Dockerfiler og compose-filer, og nedlastingene i `config/ci/unverified-downloads.json`. Deterministisk (ingen tidsstempel; serienummeret er avledet av innholdet), så `verify` sammenligner bit for bit.
**Ikke med:** OS-pakker i basebildene (apt/apk), modellvekter og annet som hentes ved kjøring; lockfiler og byggfiler under `test/`, `tests/` og `fixtures/`, også om en Dockerfile installerer derfra (heller ikke portene `install-scripts` og `supply-risk` leser npm-lockfiler der). Tarball- og git-avhengigheter følges ikke i grafen (omfang `excluded`), men gir funn.
`image:` på en compose-tjeneste med `build:` regnes som navnet på resultatet bare når navnet er `<navn>:local` (uten register og navnerom) eller `pull_policy` er `build`/`never`; ellers kan compose hente det først, og det behandles som en kilde.
Porten `sbom` er rød ved: en lockfil-oppføring som ikke er en vanlig registerpakke med integritet (`lock_entry_not_registry`, `npm_entry_not_registry`), ulik eller ekstra integritet for samme versjon (`integrity_conflict`), et basebilde uten `@sha256` eller en bildereferanse med variabel, en form i en byggfil som ikke kan tolkes (`build_file_unparsed`), og en importør uten `package.json`.
En npm-oppføring må ha `resolved` lik registerets egen adresse for navnet (ved alias: `name`-feltet) og versjonen, `https://registry.npmjs.org/<navn>/-/<basenavn>-<versjon>.tgz` (uten build-metadata), og sha512-integritet; en annen pakkes adresse, også med riktig integritet for den, er et funn.
**Innebygde oppføringer** (`inBundle`, uten egen `resolved` og `integrity`): nærmeste forfar som ikke selv er innebygd må ha egen `resolved` og liste navnet i `bundleDependencies` (eller `bundledDependencies`; `true` betyr bare navnene i `dependencies`). De listede navnene og alt under dem henter `npm ci` ikke (målt med npm 10.9.9 mot et falskt register 2026-12-31). Avhengighetene deres som er løftet opp i bundlerens mappe, slipper `sbom` men meldes av risikoporten (§5, `bundled_unpinned`): npm henter dem fra registeret uten integritet når den bundlede pakkens tarball ikke har dem. Alle andre `inBundle`-oppføringer regnes som vanlige og gir funn.

## 4. Installasjonsskript

`pnpm install --ignore-scripts` installerer uten å kjøre noe. Porten leser så de installerte pakkene (`preinstall`/`install`/`postinstall`, `binding.gyp` og `.hooks/`) og krever at hver pakke med skript står i `config/ci/install-scripts.json` med nøyaktig versjon, de samme krokene og en begrunnelse. Først deretter kjører `pnpm -r rebuild`.

- En mappe i pnpm-lageret tilskrives en pakke bare når navn og versjon i `package.json` stemmer med mappen pnpm valgte ut fra lockfilen (evt. med suffiks etter `_`). Stemmer de ikke og mappen har kroker: `manifest_mismatch`.
- pnpm 9 installerer en ikke-valgfri avhengighet for en annen plattform likevel: bare pakker merket `optional: true` for andre plattformer utelates (og telles i utskriften som ikke inspisert).
- npm-lockfiler: porten stoler på flagget `hasInstallScript` i lockfilen; tarballene leses ikke. En npm-pakke med bare `binding.gyp` og uten flagget oppdages derfor ikke, selv om `npm ci` bygger den.
- Ny oppføring: kjør porten, les hva pakken faktisk kjører, og legg oppføringen til i samme endring som avhengigheten. `dependency-check` krever eierens vurdering for HVERT nytt navn i listen (også når basens lockfiler alt har pakken, så listen ikke kan forhåndsfylles i en egen PR) og for nye kroker på et godkjent navn. En versjonsbump av en godkjent pakke (samme navn, ingen nye kroker), en fjernet oppføring og en fjernet liste er opplysninger.
- Koder: `script_not_allowed`, `script_hooks_changed`, `not_inspected` (pakken skal installeres her, men ble ikke funnet), `manifest_mismatch`, `allowlist_stale` (oppføringen finnes ikke i noen lockfil, eller pakken inspisert her, eller en npm-lockfilpakke, kjører ingen kode ved installasjon), `unreadable_manifest`.
- **Grenser:** valgfrie pakker for andre plattformer inspiseres ikke her; innebygde avhengigheter i pnpm (`node_modules` inni en pakke) inspiseres ikke for seg, og skript i repoets egne pakker dekkes ikke.
- **`PARTIAL`:** Docker-byggene kjører fortsatt installasjonsskript. `infra/local/*.Dockerfile` kjører `pnpm install --prod` med skript, og `infra/job-runner/Dockerfile.job` kjører `npm ci` med skript (jobbpakkens `postinstall` kopierer plattformbinæren). Forslag (ikke gjennomført og `NOT VERIFIED`, krever imagebygg med nett): `pnpm install --prod --ignore-scripts` og bare de tillatte byggene etterpå; i jobb-imaget `npm ci --omit=dev --ignore-scripts && npm rebuild @anthropic-ai/claude-code`. En senere oppgradering til pnpm 10 gir et lag til, siden pnpm 10 ikke kjører avhengighetsskript uten en slik liste.

## 5. Risikoporten for nye pakker

For hver `pakke@versjon` som er ny i lockfilene (pnpm og npm) mellom base og head slås registeret opp. Uten nye pakker slås ingenting opp. Innebygde npm-oppføringer (§3) slås ikke opp for seg. En løftet medlemsoppføring av en bundlet pakke har ingen kilde eller hash å sammenligne mot: den meldes som `bundled_unpinned` når `navn@versjon` er ny, og slås ikke opp i registeret med mindre samme versjon også finnes som en vanlig oppføring. Eieren må da kontrollere tarballen til den bundlede pakken.

| Alvor | Koder |
|---|---|
| Avvist | `integrity_changed`, `registry_not_found`, `integrity_mismatch`, `tarball_host_unexpected` |
| Eierens vurdering | `registry_data_unavailable`, `registry_integrity_missing`, `integrity_unverifiable`, `publish_time_unknown`, `version_too_new` (< 7 dager), `package_too_new` (< 30 dager), `install_script`, `deprecated`, `publisher_changed`, `provenance_lost`, `possible_typosquat`, `not_registry_entry`, `bundled_unpinned`, `advisory_data_unavailable`, `advisory_unverified` |

- **Fail closed:** uten kilde, ved nettverksfeil eller ved uventet svar er pakken ukjent, og porten er rød. Rådsvaret må være et kart fra pakkene det ble spurt om til lister; alt annet er ukjent. Alle hasher i lockfilen må stemme med registerets (en ekstra eller ukjent hash kan ikke kontrolleres: `integrity_unverifiable`). Aldersgrensene 7 og 30 dager er et policyvalg eieren kan endre.
- **Ingen unntaksliste (`DEFERRED`):** et funn gjør porten rød, akkurat som eierfunn i `dependency-check`; eieren avgjør ved merge. Konsekvens: en vanlig oppgradering av en listet pakke med skript gir alltid `install_script`, og en hastefiks yngre enn 7 dager gir `version_too_new`. Er jobben påkrevd (§8), må eieren merge en godtatt slik endring med bypass. Mulig senere: `install_script` som opplysning når nøyaktig `navn@versjon` står i listen, og en versjonspinnet unntaksliste med utløp, lest fra basen.
- **Råd er ubekreftet** til primærkilden er kontrollert. Porten godkjenner ingenting: enhver avhengighetsendring er fortsatt klasse E2.
- **Uten nett:** `--snapshot <fil>` (`ci-registry-snapshot/v1`). Bak en proxy må `NODE_USE_ENV_PROXY=1` settes for `--fetch`.

**Nettklienten (trusselvurdering).** `ops/supply/registry-fetch.ts` er den eneste nettklienten: kun `https://registry.npmjs.org`, ingen verdi fra `.npmrc` eller en lockfil styrer verten, ingen omdirigering, ingen legitimasjon, 30 s tidsavbrudd og 64 MiB tak. Det som sendes, er navnet (og for råd: versjonen) på de NYE pakkene, aldri hele lockfilen. Alt svaret inneholder er ubetrodd data: bare typede felt leses, og fri tekst, e-postadresser og ikke-semver-«versjoner» skrives aldri ut. Et privat pakkenavn ville bli sendt til det offentlige registeret; repoet har ingen private registerpakker i dag, og et endret register-oppsett fanges av `dependency-check`.

## 6. Byggfilene i `dependency-check`

Dockerfiler, compose, skall-skript, arbeidsflyter (også `*.yml.proposed` og `*.job.yml`), env-filer, `package.json` (bare `scripts`), Makefiler og systemd-enheter sammenlignes mot basen; bare NYE treff blir funn, og linjens innhold skrives aldri ut. En omdøpt fil sammenlignes med sin gamle sti. Tekst som bare skrives ut (`echo`, `printf`, `fail`, `command -v`) teller ikke, med mindre den går inn i et skall, en fil eller et annet program.
Koder: `build_registry_override` (register eller speil overstyrt), `build_registry_credential` (avvist: innebygd legitimasjon), `build_tls_disabled`, `build_unpinned_install`, `build_unpinned_action`, `build_unpinned_image`, `build_unparsed` (flytform, sitert nøkkel, verdi på neste linje eller annet fortsettelsestegn: les linjen) og `build_image_changed` (opplysning). Kjente, taggpinnede handlinger i den levende `ci.yml` er ikke nye og gir derfor ingen funn.
**Grenser (`PARTIAL`):** mønsterbasert. Ikke fanget: kommandoer bygd opp av variabler eller bevisst tilslørt tekst; `docker run`/`docker pull` i skript; en nedlasting lagret til fil og kjørt i et senere ledd. Heredoc-innhold leses som vanlige linjer, så en `FROM … AS x` inne i en heredoc kan få en senere `--from=x` til å se ut som et byggestadium. Sammenligningen er på linjeinnhold: en flyttet, uendret linje (også til en jobb med videre rettigheter) gir ikke nytt funn.

## 7. Proveniens

`record` skriver SBOM-en og legger til en oppføring i ledgeren `dist/supply/provenance.jsonl`: et in-toto-utsagn (SLSA provenance v1-form; **ingen SLSA-nivåpåstand**) i en DSSE-konvolutt, i en hash-kjede. Subjekt: SBOM-en, evt. `--image navn=sha256:…` og `--artifact <fil>`. Materialer: kildens commit og tre, lockfiler, Dockerfiler, compose-filer og basebildene. Utsagnet bærer plassen sin (løpenummer og forrige hash), så plassen er signert.

- Lag nøkkelpar på en offline maskin, utenfor enhver git-arbeidskopi: `node ops/security/sign-constitution.mjs keygen <privat.pem> <offentlig.pem>`. Verktøyet nekter en privatnøkkel inne i et repo, og det gjør `record` også.
- `verify --public-key` krever en gyldig signatur på HVER oppføring (`--allow-unsigned` er et uttrykkelig unntak). Uten nøkkel kontrolleres bare kjeden, og utskriften sier det.
- **Lagre hodet utenfor ledgeren.** Kjeden og den signerte plassen oppdager endring, omordning, gjenbruk og fjerning i midten; en avkortet hale oppdages BARE med `--expect-head`. En kjede bygget på nytt stoppes av signaturen når angriperen ikke har privatnøkkelen, ellers bare av `--expect-head`.
- `verify --current` godtar ikke et skittent tre, verken nå eller da oppføringen ble laget (`--allow-dirty` merkes i oppføringen).
- `dist/` er byggeutdata. For releaser: bruk `--ledger` med en plass utenfor arbeidskopien.
- Tidsstempelet kommer fra den lokale klokken.

## 8. CI

Forslaget har to jobber for forsyningsportene:

- **`supply-chain`** (ny): `setup-node` uten cache → utsjekking → `dependency-check` → `supply-risk` (begge kun på pull_request). Ingen pnpm og ingen installasjon.
- **`build-test`**: utsjekking → installasjon uten skript og pnpmfile → `install-scripts` → `sbom` → `pnpm -r rebuild` → de øvrige portene. Kontraktvakten krever rekkefølgen (`pre_rebuild_order`), så `pnpm -r rebuild` kjører aldri når `install-scripts` er rød, og portene kan ikke laste noe fra `node_modules` (`gate-isolation.test.mjs`).

Testene kjører dermed selv om en forsyningsport er rød, og `supply-risk` kjører også når `dependency-check` er rød (`!cancelled()`; GitHubs dokumentasjon, lest 2026-12-31: <https://docs.github.com/en/actions/reference/workflows-and-actions/expressions>: «A default status check of success() is applied unless you include one of these functions.»). Forslaget er regenerert (`node ops/ci/propose-ci.mjs --check` → `current`); den levende `.github/workflows/ci.yml` er uendret.

**Gjenstående risiko ved delingen:** en PR som både legger til en pakke med installasjonsskript OG fører den opp i listen, får skriptet kjørt i `build-test` før eieren har avgjort (engangs-runner, `contents: read`, ingen hemmeligheter, men skriptet kan påvirke resten av den jobben, også testresultatene). Det samme gjelder en versjonsbump av en allerede godkjent skriptpakke: `install-scripts` er grønn når navn, versjon og kroker står i listen, så den nye versjonens skript kjører i `build-test` før eieren har sett på den. Merge stoppes da av `supply-chain` bare når den er en PÅKREVD sjekk. Gjør den påkrevd før du stoler på portene.
**Gjenstående risiko ved innebygde pakker:** `bundled_unpinned` meldes av `supply-risk`, som bare kjører på `pull_request` og bare for `navn@versjon` som er nye mot basen.

**Beskyttelsesnivå (`PARTIAL`):** `config/ci/` (tillatelseslisten) samt `ops/ci/` og `ops/evolution/` er E3 (motoren kan aldri endre dem). `ops/supply/` er i dag bare E2 (krever eierens godkjenning). Forslag: legg katalogen inn i konstitusjonens E3-liste før eieren signerer den; det endrer konstitusjonen og er derfor ikke gjort i denne pakken.

**CodeQL:** to veier, begge `NOT VERIFIED`: «default setup» i repo-innstillingene (ingen fil), eller kopier `ops/ci/codeql.yml.proposed` til `.github/workflows/codeql.yml` i en endring som også oppdaterer `.github`-vakten i `ops/ci/lib/workflow.mjs` (`githubTreeProblems`), som i dag bare tillater `ci.yml` og `CODEOWNERS`. Commit-pinnene i forslaget er ikke kontrollert mot taggene; gjør det før bruk.

**Bekreftet mot dokumentasjonen (lest 2026-12-31; aldri det samme som `VERIFIED`):**

- <https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning>: «Code scanning is available for the following repository types: Public repositories on GitHub.com»
- <https://docs.github.com/en/billing/concepts/product-billing/github-actions>: «The use of standard GitHub-hosted runners is free: In public repositories»
- <https://docs.github.com/en/code-security/secret-scanning/introduction/about-push-protection> (om push-protection for brukere): «Is enabled by default Stops you from pushing secrets to public repositories on GitHub»

Alt annet om GitHubs oppførsel her er `NOT VERIFIED`.

## 9. Eierens steg

1. Slå på Actions og ta `ops/ci/ci.yml.proposed` i bruk (se `WPOPS2B_CI_GATES.md`).
2. Gjør `supply-chain` til påkrevd sjekk sammen med `build-test`, `windows-git-auth` og `gitleaks`. Regelsett-utkastet i `ops/security/github-governance/` navngir i dag bare de tre (testen krever nøyaktig jobbene i den levende `ci.yml`): legg `supply-chain` inn i samme PR som tar `ci.yml` i bruk (ellers er testen rød). Velg en bypass-aktør først (se README der), ellers kan en bevisst avhengighetsendring ikke merges.
3. Velg CodeQL-vei (§8).
4. Slå på push-protection for repoet (Settings → Code security), hvis planen din har den.
5. Lag signeringsnøkkelen (§7) og bestem når releaser skal få en proveniens-oppføring.
6. Gå gjennom `config/ci/install-scripts.json`.
7. Planlegg oppgradering av versjoner med kjente råd som egen pakke (klasse E2). En engangskontroll mot registerets rådata 2026-12-31 viste ubekreftede råd for noen låste versjoner; oversikten ligger i pakkerapporten, ikke her.
8. Valgfritt: Dependabot til oppdagelse (hver endring er uansett E2).

## 10. Når en port er rød

| Port (jobb) | Gjør dette |
|---|---|
| `install-scripts` (`build-test`) | Les skriptet. Ønsket: legg oppføringen til i `config/ci/install-scripts.json`. Uventet: fjern eller bytt pakken. |
| `supply-risk` (`supply-chain`) | Sjekk pakken mot primærkilden. Vent, velg en annen versjon, eller godta funnet bevisst ved merge. `integrity_*` og `registry_not_found`: stopp og undersøk. |
| `sbom` (`build-test`) | Rett kilden (register, integritet, bildepinning); porten har ingen unntak. |
| `dependency-check` (`supply-chain`) | Se funnkoden; `rejected` kan ikke godkjennes uten å endre innholdet. |
