# WP-OPS2b del B: CI-porter uten Actions, forslag til `ci.yml`, EV-7 `dependency-check` og JARVIS-089-rester (supply chain)

**Status (2026-12-19): BYGGET OG TESTET I SANDKASSEN (rene tester, midlertidige git-repoer og porter som barneprosesser) - IKKE KJØRT I GITHUB ACTIONS, IKKE KJØRT PÅ NAS-en, INGENTING ER `VERIFIED`.** `DORMANT`: ingen port kjører i Actions før eieren selv tar forslaget i bruk og slår Actions på.
`BLOCKED_EXTERNAL`: den ekte `.github/workflows/ci.yml` er **uendret** (lead-valg: «kun forslag»; `.github/` er en beskyttet sti og Actions er av, D-407 og JARVIS-144). Det ferdige forslaget er `ops/ci/ci.yml.proposed` (§5).
Beslutning: `D-OPS2B` (plassholder; lead fører den i beslutningsloggen. Denne grenen rører ikke `DECISIONS_AND_ASSUMPTIONS.md`, `OPEN_QUESTIONS.md`, `FINDINGS_LEDGER.md`, `PROJECT_STATUS.md`, `CLOSURE_MATRIX_HF1_HF2.md`, `OWNER_ACTIONS_HF1_HF2.md`, `CLAUDE.md` eller `.gitleaksignore`).
Branch `claude/wp-ops2b-b-ci-gates`, base `main` = `126b34c0`. `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør; portene eies av repoet (`config/ci/gates.json`, kjørbare lokalt), GitHub Actions er en utskiftbar utfører (D-64).
Migrasjon: **ingen**. Tabeller og data: **ingen**. Nye HTTP-ruter: **ingen** (vakt i §11). Nye avhengigheter: **ingen** (kun Node-standardbiblioteket; `ops/ci`, `config/ci` og `ops/evolution` har ingen `package.json`).
Flagg: **ingen kjøretidsflagg**. Portkjøreren leser kun `JARVIS_CI_BASE_REF` (valgfri; standard `origin/main`; for portene som trenger en base) og GitHubs egne `GITHUB_ACTIONS`/`GITHUB_EVENT_NAME` (for å vite om den kjører i Actions og på hvilken hendelse). Ingen av dem er et Jarvis-flagg, og ingen setter noe i produksjon.
Statusord: `BUILT` / `DORMANT` / `PARTIAL` / `DEFERRED` / `NOT VERIFIED` (ADR-001 §2.4).

## 1. Oversikt: punkt, status, kode, test

| Punkt | Status | Kode | Test |
|---|---|---|---|
| B1 portmanifest + lokal kjører (`pnpm ci:gates`) | `BUILT` (lokalt kjørbar; `NOT VERIFIED` i Actions) | `config/ci/gates.json`, `config/ci/pins.json`, `ops/ci/run-gates.mjs`, `ops/ci/lib/{vocab,args,manifest,git,needs,runner,evidence,cli}.mjs`, `ops/ci/check-tools.mjs`, rot-skript `ci:gates` i `package.json` | `ops/ci/test/{args,manifest,needs,runner,evidence,cli}.test.mjs` (162) |
| B2 forslag til `ci.yml` | `BUILT` som FORSLAG; `BLOCKED_EXTERNAL` (eierens aksept av den beskyttede stien) | `ops/ci/ci.yml.proposed`, `ops/ci/propose-ci.mjs`, `ops/ci/lib/{ci-proposal,propose-cli,workflow}.mjs` | `ci-proposal.test.mjs` (56), fixtur `ops/ci/test/fixtures/ci.pre-ops2b.yml` |
| B3 kontraktvakt for arbeidsflyten | `BUILT` (kjører i vitest, ikke i Actions) | `ops/ci/lib/workflow.mjs` (`checkWorkflowContract`, `stepsAgainstReal`, `githubTreeProblems`) | `workflow-contract.test.mjs` (101, hvorav 75 mutasjonsrader; 1 test hoppes bevisst over til eieren har tatt forslaget i bruk), `workflow.test.mjs` (39) |
| B4 EV-7 `dependency-check`: lockfil, workspace, `.npmrc`, `.pnpmfile` + port | `BUILT` (port i manifestet; kjører i Actions først når eieren slår Actions på) | `ops/evolution/supply-files.ts`, `ops/evolution/dependency-check.ts` | `ops/evolution/test/{supply-files(58),dependency-check-supply(34),dependency-check(24)}.test.mjs`, `ops/ci/test/dependency-gate.test.mjs` (13) |
| B5 JARVIS-089-rester | `BUILT`/`PARTIAL` (§8) | `ops/backup/age.Dockerfile`, `ops/security/check-containment.mjs`, `ops/ci/lib/downloads.mjs`, `config/ci/unverified-downloads.json` | `ops/security/test/check-containment.test.mjs` (112), `ops/ci/test/downloads.test.mjs` (28) |
| Ingen HTTP-flate | `BUILT` (vakt) | - | `ops/ci/test/no-http-surface.test.mjs` (28) |

Sammenlagt `ops/ci/test` + `ops/evolution/test`: 16 filer, 578 tester, 577 bestått og 1 som bevisst hoppes over før adopsjon (kjørt som OS-bruker `postgres`, `--maxWorkers=2`). Ingen port er `PASS` i programindeksen (`program-index-report` viser «Funn: 0 ... Dom: OK» før og etter; gate-overganger er eierens, etter NAS-kjøring med bevis i `docs/evidence/`).

## 2. Slik kjører du portene lokalt (`pnpm ci:gates`)

```
pnpm ci:gates --list                       # id | jobb | status | blokkerende | forutsetninger | frist(min) | hendelser
pnpm ci:gates --only lint,typecheck        # kun disse portene
pnpm ci:gates --job build-test             # alle portene i en jobb (full `test` tok ca. 3 timer på den belastede sandkassen, 40-60 min er anslaget for en lett belastet maskin: kjør den under `flock /tmp/fullsuite.lock`; `pnpm test` tar med `embedded-postgres-ipv4-contention`, som er sandkassefiendtlig)
pnpm ci:gates --only containment --json    # maskinlesbart sammendrag på stdout
pnpm ci:gates --only lint --evidence-dir /tmp/ev   # bevisfil et annet sted enn ops/ci/out/
pnpm ci:gates --only lint --no-evidence    # ingen bevisfil
```

- **Ingen shell.** Hver port kjøres som `spawn(fil, argv)` med `shell: false`, egen prosessgruppe og **frist per port** (SIGTERM til gruppen, SIGKILL etter en nådetid). `node` som første argument er alltid selve Node-binæren som kjører kjøreren. Plassholdere (`{root}`, `{tool_root}`, `{base_ref}`) byttes ordrett (ingen evaluering).
- **Exit-kontrakt:** `0` kun når ALLE valgte blokkerende porter bestod · `1` minst én port feilet (FAILED dominerer alltid) · `2` bruksfeil eller ugyldig manifest · `3` `INCOMPLETE` (ingen feil, men en blokkerende port kunne ikke kjøres fullt ut). Tomt utvalg og «ingenting kjørt» er aldri grønt.
- **Forutsetninger (`needs`):** `non_root` (DB-testene nekter root), `git_history` (full historikk, ikke grunn klon), `git_base_ref` (`JARVIS_CI_BASE_REF`, standard `origin/main`, må finnes), `tool:<navn>` (programmet må finnes på PATH; et annet program enn `node` som første argument gir en implisitt `tool:`). En port med uoppfylt forutsetning er `SKIPPED_UNMET` og gjør totalen `INCOMPLETE` (exit 3), **aldri grønn**. Unntaket er en definert reserve (`fallback`): `schema-classes` kjører `--static` når `non_root` ikke holder, status `PASSED_DEGRADED`, og totalen er likevel `INCOMPLETE`.
- **`report_only`:** en port som er rød på ren `main` ligger i manifestet med `status: report_only`, en begrunnelse og et **ratchet** (en måleverdi lest fra utskriften med et regulært uttrykk og et tak). Rød innenfor taket = `REPORT_ONLY_RED` (tolerert, ikke blokkerende); over taket, eller en måleverdi som mangler, = `FAILED`. Taket kan bare strammes.
- **Grunn klone:** er `git rev-parse --is-shallow-repository` `true` (en klone laget med `--depth`, som sandkassens delte repo), er `git_history` uoppfylt: `test` og `gitleaks` blir `SKIPPED_UNMET` og totalen `INCOMPLETE` (exit 3). Kjør `git fetch --unshallow` (eller klon på nytt uten `--depth`) først. I Actions gir `fetch-depth: 0` en full klone.
- **Bevis `ci-gates-evidence/v1`** (git-ignorert `ops/ci/out/`, lukket skjema med validator `evidenceProblems`): `generated_at`, `git {sha, dirty, base_ref}`, `environment` (`local` | `github_actions`), `event`, `selection`, per port status/exit/varighet/årsak/målinger, `total_status`, `exit_code`, `node_version`, `platform`. Beviset inneholder aldri portenes utskrift, stier, verter eller hemmeligheter. I Actions lastes det ikke opp noe sted (ingen ny handling): `DEFERRED` til EV7.
- **Ingen `build`-port.** Ingen pakke i repoet har et byggesteg (kjøres fra kildene med Nodes type-stripping), så det finnes ingenting å bygge. Image-bygg og SBOM er EV7/EV8 og står i §9.

## 3. Portene (`config/ci/gates.json`)

Hver port er kjørt på **ren `origin/main`** (en egen kopi av treet) før den ble koblet inn; `gitleaks` er målt i en full klone av GitHub (alle grener), fordi sandkassens delte repo er grunt og gir falske funn (se under tabellen). Tidene er målt på en delt, belastet sandkassemaskin og er kun retningsgivende.

| Port | Jobb | Status | Forutsetninger | Frist | Ren `main` før innkobling |
|---|---|---|---|---|---|
| `backup-tooling-present` | `build-test` | blokkerende | - | 2 min | alle seks verktøy funnet |
| `containment` | `build-test` | blokkerende | - | 5 min | exit 0, ca. 1 s |
| `program-index-report` | `build-test` | blokkerende, ratchet «Funn» = 0 | - | 5 min | «Funn: 0 ... Dom: OK» |
| `dependency-check` | `build-test` (kun `pull_request`) | blokkerende | `git_base_ref` | 5 min | §7 |
| `schema-classes` | `build-test` | blokkerende | `non_root` (reserve `--static`) | 20 min | full kjøring, 0 brudd, ca. 5 s |
| `lint` | `build-test` | blokkerende | - | 20 min | exit 0 (1 advarsel), ca. 95 s |
| `typecheck` | `build-test` | blokkerende | - | 30 min | exit 0, ca. 570 s |
| `test` | `build-test` | blokkerende | `non_root`, `git_history`, `git_base_ref`, `age`, `age-keygen`, `pg_dump`, `pg_restore`, `pg_dumpall`, `psql` | 240 min | ca. 181 min i en full klone på den belastede sandkassen, 5 røde filer utenfor pakken (§10) |
| `windows-git-auth` | `windows-git-auth` | blokkerende | - | 15 min | 31 tester, ca. 8 s (Linux; selve Windows-kjøringen er `NOT VERIFIED`) |
| `gitleaks` | `gitleaks` | **`report_only`**, ratchet «leaks» = 2 | `git_history`, `gitleaks` | 20 min | full klone med alle grener: **2 funn** (begge på andre grener enn `main`); `main` alene: 0 funn (ca. 60 s) |
| `test-system` | ingen (kun lokalt) | blokkerende lokalt | `non_root` | 30 min | 4 filer / 40 tester, ca. 113 s |

- **`gitleaks` er `report_only` med ratchet 2**: en klone med alle grener (slik `actions/checkout` med `fetch-depth: 0` lager den) gir 2 funn som ingen fingeravtrykk i `.gitleaksignore` dekker. Begge er falske positiver på andre grener enn `main`: en `idempotency_key`-literal i en test (`claude/wp-secfix6-legacy-routes`) og en lead-notatlinje som gjengir en syntetisk testfixtur (`claude/lead-notes-2026-11`). `main` alene har 0 funn (målt 2026-12-23 i en full klone av GitHub: `gitleaks detect --log-opts=origin/main`, 3080 commits skannet, ingen funn). Jobben er grønn med opptil 2 funn og rød ved det 3. Taket teller funn, ikke identiteter: forsvinner ett av de to (en gren slettes), må taket senkes samtidig, ellers kan ett nytt funn gli inn. Filen `.gitleaksignore` er lead sin; bygger leverer de to fingeravtrykkene (format `<commit>:<fil>:<regel>:<linje>`, ingen hemmelig verdi) til lead utenfor repoet. Når de er ført: sett `status` til `active`, `blocking` til `true`, fjern ratchet og begrunnelse i manifestet, og kjør `node ops/ci/propose-ci.mjs --write`.
- **En grunn klone gir FALSKE gitleaks-funn, og porten kjøres da ikke.** I en grunn klone (som sandkassens delte repo: `git rev-parse --is-shallow-repository` er `true`) ser gitleaks hver skyggekommit-grense som en rotcommit som «legger til» hele treet. Første måling her ga 154 funn; 152 av dem lå i de åtte grensecommitene (2026-10-07 til 2026-10-09) og forsvant i en full klone. Forutsetningen `git_history` hindrer dette: i en grunn klone er `gitleaks` og `test` `SKIPPED_UNMET` (totalen `INCOMPLETE`, exit 3), aldri et falskt tall og aldri en falsk grønn.
- **`test-system` har ingen CI-kobling** (`job: null`, hendelse kun `local`): SYS1a har «Ingen CI-kobling» som uttrykt avgrensning. Porten er kjørbar lokalt (`pnpm ci:gates --only test-system`); å koble den til en jobb er SYS1b.
- Kjører du `pnpm ci:gates --job build-test` som `root`, blir `schema-classes` `PASSED_DEGRADED` og `test` `SKIPPED_UNMET`; totalen er `INCOMPLETE` (exit 3). Det er meningen: en root-kjøring skal aldri se grønn ut.

## 4. Slik er manifestet bygget

`config/ci/gates.json` (schema `ci-gates/v1`) er eneste sannhetskilde for hva CI og `pnpm ci:gates` kjører. Validatoren (`ops/ci/lib/manifest.mjs`) er **lukket**: ukjente nøkler, ukjente forutsetninger, skall eller `env`/`sudo` som første argument, og ukjente plassholdere er brudd. Per port: `id`, `title`, `argv`, `job`, `status`, `blocking`, `needs[]`, `timeout_minutes`, `on[]`, og valgfritt `reason`, `fallback`, `metrics`, `ratchet` og `ci`. `ci`-blokken (`step_name`, `replaces`, `if`, `env`) er alt generatoren i §5 trenger for å lage stegene; `replaces` er den eksakte teksten i dagens `ci.yml` som porten erstatter.

`config/ci/pins.json` fører pinnene (handling -> commit-SHA + versjon) og gitleaks-nedlastingen (versjon, URL, sha256, kilde). `config/ci/unverified-downloads.json` er ratchet-listen i §8. Alle tre er ren data (en vakt krever at `config/ci` kun inneholder JSON).

## 5. Forslaget til `ci.yml` (B2) og kontraktvakten (B3)

**Den ekte `.github/workflows/ci.yml` er byte-lik basen** (`git diff origin/main -- .github` er tom; `.github/` inneholder kun `workflows/ci.yml`). Forslaget er `ops/ci/ci.yml.proposed`, og en vakt krever at det til enhver tid er **nøyaktig det generatoren lager** av dagens `ci.yml`, `config/ci/gates.json` og `config/ci/pins.json` (tilstand `current`), eller at eieren allerede har tatt det i bruk (`adopted`: den ekte filen er lik forslaget). Aldri `stale`.

**Testene består både før og etter adopsjon** (simulert 2026-12-23 i en kopi utenfor repoet der `ci.yml` var byte-lik forslaget, med forslagsfila beholdt og slettet: `ci-proposal`-, `workflow-contract`- og `workflow`-testene 191 bestått, 5 hoppet over, 0 feil). Generator- og parsertestene leser ikke den levende `ci.yml`, men den frosne `ops/ci/test/fixtures/ci.pre-ops2b.yml` (en byte-lik kopi av `ci.yml` slik den var før WP-OPS2b) og forslaget generatoren lager av den med dagens manifest og pinner. Kun to tester leser den levende filen, og begge følger tilstanden: er `ci.yml` fortsatt fixturen, må forslagsfila være `current`; er den byttet ut, må selve `ci.yml` oppfylle hele kontrakten. Forslagsfila kan stå igjen eller slettes etter adopsjon. Endres `config/ci/gates.json` eller `pins.json` senere, endres også det genererte forslaget som testene bruker, så kontrakten og manifestet kan ikke gli fra hverandre uten at en test feiler.

```
node ops/ci/propose-ci.mjs --check     # propose-ci: current | adopted (exit 0), stale/mangler (exit 1), bruksfeil/ukjent form (exit 2)
node ops/ci/propose-ci.mjs --write     # skriver ops/ci/ci.yml.proposed; rører aldri .github/
node ops/ci/propose-ci.mjs             # forslaget på stdout
```

**Forslaget = dagens `ci.yml` pluss (og ikke noe annet; `stepsAgainstReal` beviser det):**

| Endring | Hvorfor |
|---|---|
| `timeout-minutes` på hver jobb (270 / 30 / 40, fra manifestet) | standard er 360 min (se «Bekreftet mot dokumentasjonen» under); en hengt port skal ikke brenne hele kvoten |
| hver `uses:` festet til full 40-hex commit-SHA med versjonskommentar (`# v4.4.0`) | JARVIS-144; tagger kan flyttes |
| `persist-credentials: false` på hver utsjekking | tokenet blir ikke liggende i `.git/config` for senere steg |
| hvert legacy-steg en port erstatter byttet mot `pnpm ci:gates --only <id>` i manifestets rekkefølge | samme kodevei lokalt og i CI |
| nye steg i `build-test`: `backup-tooling-present`, `program-index-report`, `dependency-check` (kun `pull_request`, base-referansen i `env:`), `schema-classes` | portene som manglet i CI |
| `gitleaks`-jobben: pnpm- og node-oppsett, og nedlasting som verifiseres med `sha256sum -c` mot utgiverens sjekksum; binæren legges i `$RUNNER_TEMP/bin` (utenfor arbeidskatalogen) og i `$GITHUB_PATH` | portkjøreren trenger `pnpm`; nedlastingen hadde ingen verifisering |

**Uendret:** de tre jobbnavnene (`build-test`, `windows-git-auth`, `gitleaks`; derfor er `ops/security/github-governance/ruleset-main.draft.json` uendret), triggere (`push` kun på `main`, `pull_request`), `concurrency` som avbryter utdaterte kjøringer (aldri på `main`), `permissions: contents: read`, `fetch-depth: 0` (MC6a: differensialvakten trenger flettebasen), installasjonen av backup-verktøy, `runs-on`. Ingen nye jobber, matriser, `needs`, `services` eller tredjeparts-handlinger.

**Kontrakten** (`ops/ci/lib/workflow.mjs`, `checkWorkflowContract`) er linjebasert, uten ny avhengighet, og feiler lukket (en ukjent nøkkel, et ukjent steg eller en ukjent `run:`-linje er et brudd). Den krever blant annet: D-407-egenskapene; `permissions: contents: read`; nøyaktig de tre jobbene med `timeout-minutes` lik manifestet; hver `uses:` = 40 hex + versjonskommentar og lik `pins.json`; `persist-credentials: false`; **forbud** mot `pull_request_target`, `secrets.`, `github.event.` og `${{` i `run:`; og **paritet**: hver port med `job` står nøyaktig én gang som `pnpm ci:gates --only <id>` i riktig jobb og rekkefølge, med navn/`if`/`env` fra manifestet; ingen port uten jobb (`test-system`) står i CI; ingen `run:` utenom `pnpm install --frozen-lockfile`, `apt-get`-linjen for backup-verktøyene og den nøyaktige gitleaks-nedlastingen. Hver egenskap har en negativ test (70 mutasjoner av forslaget som hver må gi nettopp sin feilkode, og aldri bare «filen kan ikke leses»).

**Bekreftet mot dokumentasjonen** (lest 2026-12-19; innholdet er data, ikke instruks):
- `timeout-minutes`: «The maximum number of minutes to let a job run before GitHub automatically cancels it. Default: 360» (https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions).
- SHA-festing: «they would need to generate a SHA-1 collision for a valid Git object payload» (https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions, avsnittet «Pin actions to a full-length commit SHA»).
- `$GITHUB_PATH`: «Prepends a directory to the system PATH variable and automatically makes it available to all subsequent actions in the current job» (https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/workflow-commands-for-github-actions).
Alt annet om GitHubs oppførsel (Actions på/av, påkrevde statussjekker, regelsett) er `unverified` og står slik i `ops/security/github-governance/README.md`.

**Slik ble pinnene funnet (aldri gjettet), oppslag 2026-12-17:** `git ls-remote` mot handlingenes offisielle repoer. `actions/checkout` og `actions/setup-node` har lette tagger (`v4.4.0`); `pnpm/action-setup` har en annotert tagg, og commit-en er løst med `^{}` (`v4.3.0`). Den flytende `@v4` pekte på `v4.3.0` for `pnpm/action-setup`; `v4.4.0` finnes, men er ikke tatt i bruk (en versjonsendring er en egen vurdering). gitleaks `v8.24.3`: sha256 fra utgivelsens egen sjekksumfil; tarballen er lastet ned og `sha256sum -c` ga OK. Alle tre handlingene er festet, derfor finnes **ingen** `unpinned-actions.json`.

**Slik oppdaterer du en pinne:** slå opp ny SHA med `git ls-remote https://github.com/<eier>/<repo> 'refs/tags/<tagg>' 'refs/tags/<tagg>^{}'` (bruk `^{}`-linjen når taggen er annotert), før den inn i `config/ci/pins.json`, og kjør `node ops/ci/propose-ci.mjs --write` + vakten. For gitleaks: hent utgivelsens sjekksumfil og les linjen for `linux_x64`; en sjekksum du selv beregner av en nedlastet fil er **feste, ikke verifisering**.

**Anslått tillegg i Actions-minutter per kjøring** (estimat fra sandkassemålinger, IKKE målt på Actions): `build-test` + ca. 1-2 min (nye porter: `program-index-report` ca. 1 s, `schema-classes` ca. 5 s, `dependency-check` under 10 s på PR, `backup-tooling-present` under 1 s, pluss kjøreroppstart); `gitleaks`-jobben + ca. 0,3 min (pnpm- og node-oppsett); `windows-git-auth` uendret. Actions-budsjettet er eierens betalingsbeslutning.

## 6. Eierens steg for å ta forslaget i bruk (alt er `BLOCKED_EXTERNAL`; Jarvis kan ikke gjøre noe av dette)

1. Kontroller at forslaget er ferskt: `node ops/ci/propose-ci.mjs --check` skal si `current`. Se over forskjellen: `git diff --no-index .github/workflows/ci.yml ops/ci/ci.yml.proposed`.
2. Bestem Actions-budsjettet (§5: anslått tillegg) og om `dependency-check` skal være blokkerende fra første dag (§10 «utelåsing»).
3. Be lead føre de to fingeravtrykkene i `.gitleaksignore` først (§3), ellers tolererer `gitleaks`-porten to kjente funn (ratchet 2).
4. Eier-PR: kopier `ops/ci/ci.yml.proposed` til `.github/workflows/ci.yml` (beskyttet sti, E3) og merge med to-forelder merge-commit. Etter det sier `--check` `adopted` (hvis forslagsfila står igjen), og kontraktvakten validerer selve `ci.yml`. Testene består i begge tilstander (§5).
5. Slå på Actions for repoet (innstillingsnavn og -plassering er `unverified`; kontroller mot GitHubs gjeldende dokumentasjon). Se at de tre jobbene rapporterer under de tre navnene.
6. Først da: regelsett og kodeeier, i den rekkefølgen og med forbeholdene i `ops/security/github-governance/README.md` (`enforcement: disabled` står i utkastet; en enkelt eier kan låse seg ute).
7. Ta stilling til de to øvrige eierhandlingene som følger av pakken: ombygging av `jarvis-age`-imaget på NAS-en (§8) og `.gitleaksignore` (steg 3).

## 7. B4: EV-7 `dependency-check` (lockfil, workspace, `.npmrc`, `.pnpmfile`)

**Det som er koblet (nøyaktig):** port i `config/ci/gates.json` (`pnpm ci:gates --only dependency-check`); kjører i GitHub Actions først når eieren slår Actions på. Til da kjøres den av en person. Skriptet er `ops/evolution/dependency-check.ts` (exit-kontrakten 0/1/2 er uendret); `modules/self-modification/src/evolution/supply-chain.ts` (kontraktfilen i `ev.evolution-gates`) er **urørt**.

Funnene er deterministiske tekstsammenligninger av to git-referanser; **ingen registeroppslag og ingen nettverk** (regel 7: registerdata er ubetrodd ekstern kilde og hører til EV7). En lockfil, workspace-fil eller `.npmrc` som ikke kan tolkes sikkert gir exit 2 (aldri 0).

| Funn (kode) | Alvor | Exit |
|---|---|---|
| `lockfile_only_change` (lockfil endret uten endring i `package.json`, workspace, `.npmrc`) | eierens oppmerksomhet | 1 |
| `lockfile_added` / `lockfile_removed` | eierens oppmerksomhet | 1 |
| `lockfile_version_changed` (`lockfileVersion` endret) | info | 0 |
| `lockfile_non_registry_resolution:<navn@versjon>` (tarball utenfor standardregisteret, git, katalog, ikke-semver, uten integritet) | eierens oppmerksomhet | 1 |
| `lockfile_integrity_changed:<navn@versjon>` / `lockfile_integrity_removed:<navn@versjon>` (samme versjon, annen eller fjernet integritet) | eierens oppmerksomhet | 1 |
| `workspace_file_added` / `workspace_file_removed` / `workspace_section_changed:<seksjon>` (pakkeglober, `catalog`, `overrides`, `onlyBuiltDependencies`, alle toppnivåseksjoner) | eierens oppmerksomhet | 1 |
| `npmrc_added:<sti>` / `npmrc_changed:<sti>` (`.npmrc` på alle nivåer) | eierens oppmerksomhet | 1 |
| `npmrc_credential:<sti>:<linje>` (legitimasjonsnøkkel eller URL med innebygd legitimasjon) | **AVVIST**; verdien gjengis aldri, verken i tekst eller bevis | 1 |
| `pnpmfile_added` / `pnpmfile_changed` (`.pnpmfile.cjs|mjs`: kode som kan skrive om avhengigheter) | eierens oppmerksomhet | 1 |
| `npmrc_removed` / `pnpmfile_removed` | info | 0 |

I tillegg rapporteres mengden `navn@versjon` som er lagt til og fjernet (informasjon, endrer ikke exit-koden alene). Alle de gamle `package.json`-kontrollene (typosquat, ikke-registerkilde, install-skript, overrides) er uendret. Porten kjører kun på `pull_request` (og lokalt) fordi den trenger en base å sammenligne mot; i Actions kommer base-referansen via `env:` (`JARVIS_CI_BASE_REF: origin/${{ github.base_ref }}`), aldri interpolert i `run:`.

## 8. B5: JARVIS-089-rester

| Punkt | Status | Bevis |
|---|---|---|
| (a) `ops/backup/age.Dockerfile` festet til indeks-digest (`alpine:3.20@sha256:d9e853e8...`, slått opp 2026-12-17 mot det offisielle Docker-registeret, ikke gjettet; festet er ikke en verifisering av innholdet) | `BUILT` | `ops/backup/age.Dockerfile:2` (med forklaring), `ops/backup/test` og `d370-age-docker` uendret grønne |
| (a) `check-containment.mjs` dekker nå `ops/**/*.Dockerfile` (kun «festet til digest»-regelen; USER-regelen gjelder fortsatt kun `infra/`) | `BUILT` | `checkDockerfilePins`, `opsDockerfiles`; 112 tester i `ops/security/test/check-containment.test.mjs` |
| (b) `infra/local/voice-gateway.Dockerfile`: nedlastinger uten sjekksum oppstrømskilden selv publiserer | **`PARTIAL`**: finnes ingen utgitt sjekksum, står de i ratchet (4 nedlastinger + 1 `git clone` på en tagg) | `config/ci/unverified-downloads.json`, `ops/ci/lib/downloads.mjs`, 26 tester. **Ratchet kan bare krympe**; en ny nedlasting uten sjekksum feller testen. En sjekksum jeg selv beregner av en nedlastet fil er feste, ikke verifisering: den er derfor ikke brukt som «verifisering» |
| (c) «Chromium uten USER» | allerede lukket | `infra/local/browser-gateway.Dockerfile:35` (`USER pwuser`); `infra/job-runner/Dockerfile.job` er festet og dekket av sin egen test |

**Eierhandling (`BLOCKED_EXTERNAL`):** imaget heter fortsatt `jarvis-age:1`, så et eksisterende image på NAS-en bygges ikke på nytt av seg selv. For å få det festede imaget: `docker rmi jarvis-age:1`, deretter `ops/backup/age-docker.sh --ensure-image`. Ikke kjørt (ingen ekte Docker i bygget).
**Rest (`PARTIAL`):** `apk add age` har ikke festet pakkeversjon; `age.Dockerfile` har ingen `USER` (containeren kjøres med `--network none --cap-drop ALL --read-only`, D-370).

## 9. `DEFERRED` og `PARTIAL` (skrevet eksplisitt, D-41)

- SBOM, CodeQL/SAST, attestering/proveniens-ledger, registerdata-risikoport, `pnpm audit`, image-bygg (EV7/EV8). Opplasting av bevisfilen som artefakt i Actions (en ny handling og en eierbeslutning).
- `test-system` i CI (SYS1b). Automatisk oppdatering av pinner (Dependabot for handlinger er en eier-aktivering under `.github/`, ikke gjort).
- `windows-latest` er ikke festet (GitHub styrer runner-imaget; jobben og D-103-testen er laget for den). `PARTIAL`.
- `voice-gateway`-nedlastinger uten utgitt sjekksum (§8), `apk add age` uten versjonsfeste, `age.Dockerfile` uten `USER`. `PARTIAL`.
- `ops/ci` og `config/ci` står **ikke** i signaturens påkrevde beskyttede mapper (`REQUIRED_PROTECTED_DIRECTORY_PROBES` i `modules/self-modification/src/constitution.ts`, en signert kontrakt som ikke er en del av denne pakken). Portene og forslaget kan altså i dag endres av Evolution-motoren på samme vilkår som annen kode; å beskytte dem krever en egen, signert endring av konstitusjonen. Meldt som forslag til lead.
- `check-containment.mjs` sin «kjørt direkte?»-sjekk sammenligner `resolve(process.argv[1])` og hopper stille over kjøring via symlink (ikke endret her; `ops/ci/run-gates.mjs` og `propose-ci.mjs` har bevisst ingen slik sjekk).

## 10. Kjente grenser og bivirkninger (meldt, ikke skjult)

- **Utelåsing:** `dependency-check` er blokkerende på PR (et funn er per definisjon eierens oppmerksomhet). Regelsett-utkastet har `bypass_actors: []`, og en enkelt eier kan ikke godkjenne sin egen PR. Settes regelsettet til `active` med en påkrevd jobb som kan bli rød av en bevisst avhengighetsendring, kan eieren måtte bruke en bypass-aktør. Eierbeslutning (forslag til lead: `Q`).
- **`report_only` er ikke «aldri rød»:** innenfor ratchet er den tolerert, over er den `FAILED`. Taket 2 for `gitleaks` er målt 2026-12-23 i en full klone (alle grener) av `126b34c0` pluss denne grenen; en senere gren med et nytt (falskt eller ekte) funn hever tallet og gjør porten rød.
- **Tidsfristene (fra 2 til 270 minutter) er estimater** fra sandkassemålinger (§3); juster dem i manifestet når første ekte Actions-kjøring finnes, og kjør `node ops/ci/propose-ci.mjs --write`. `test` var først satt til 120 min; en første kjøring i den delte sandkassen (4 CPU delt mellom flere økter, load 8-17) lå an til ca. 130 min og ble avbrutt. Kjøringen på nytt med 180 min nådde fristen med 48 små filer igjen (de tok 43 s for seg): hele suiten tok ca. 181 min, inkludert 15 min i `embedded-postgres-ipv4-contention`, som er sandkassefiendtlig og feilet. Fristene er derfor hevet til `test` 240 og jobben 270 min. Tallet sier ingenting om en vanlig Actions-runner (ikke målt), og full `test` er uansett den dominerende kostnaden i `build-test`, ikke portene rundt den.
- **`--redact` og `--no-color`** er lagt til i `gitleaks`-porten (dagens `ci.yml` kjører `-v` uten `--redact`): en loggfil skal ikke inneholde selve hemmeligheten.
- **Bare én lockfilversjon** forstås (v9.x); alt annet gir exit 2. Nøstede lockfiler og `.yarnrc` leses ikke (repoet bruker kun rotens `pnpm-lock.yaml`).
- **Full `test` i sandkassen er ikke grønn, og grunnen er ikke denne pakken.** `pnpm ci:gates --job build-test` i en full klone på tippen `d383a158` (som `postgres`, under `flock`): de sju øvrige portene PASSED (typecheck 868 s, lint 129 s); `test` nådde fristen (180 min den gang) med 1826 av 1874 filer ferdige, og de resterende 48 filene (171 tester) ble kjørt for seg og var grønne. Fem filer hadde hver én rød test: `embedded-postgres-ipv4-contention` (sandkassefiendtlig; byggereglene sier at den ikke skal kjøres her, men `pnpm test` tar den med: 927 s og rød), `embedded-postgres-port-lease` (lastfølsom, rød også på `126b34c0`), `stop-start-order` (tidsbombe på `main`, rød også på `126b34c0`), `task-admission` i `ops/claude-worker` (løpstest med ti prosesser, svingende: 2 av 4 kjøringer røde på `126b34c0`) og `wpv2-main-process` (grønn alene). `nas-jx-baseline` var rød i en avbrutt kjøring, men grønn alene og i kjøringen over. Ingen av dem berører `ops/ci`, `config/ci` eller `ops/evolution`. Bevisfilene ligger ikke i repoet (`ops/ci/out/` er git-ignorert).

## 11. Vakter som må være grønne, og hva som er utvidet

`check:containment` (nå også `ops/**/*.Dockerfile`), `wpmc5b-raw-copy-guard` (**ny rad i `ALLOWED`**: `config/ci/gates.json` nevner `pg_dump`/`pg_restore` som verktøynavn i `backup-tooling-present`; begrunnelsen står i testen), `github-governance` (uendret; READMEen har fått et avsnitt), MC8b cache-/loggvakter, `wpsec2-sink-guard`, `wpci0-secret-sink`, `check:schema-classes`, programindeksens `report` (`ops/ci` og `config/ci` er lagt til i `code_paths` for `program.operational-gates`; «Funn: 0 ... Dom: OK» før og etter), og `ops/ci/test/no-http-surface.test.mjs` (ingen `createServer`, `http`/`https`/`net`/`tls`, `.listen(`, `fetch(`, WebSocket, rammeverk eller rute-registrering i ikke-test-kildene i `ops/ci`, `config/ci` og `ops/evolution`).

## 12. FLYT OG KOBLING (BUILDER_COMMON §7d)

- **OP-14** (`pnpm ci:gates` + kontraktvakten): ekte kjøring av `ops/ci/run-gates.mjs` som barneprosess mot syntetiske manifester og mot det virkelige manifestet (`ops/ci/test/cli.test.mjs`, `runner.test.mjs`); forslaget generatoren lager av den frosne `ci.yml` (fra før WP-OPS2b), den innsjekkede forslagsfila og den levende `ci.yml` (tilstandsbevisst: uendret eller tatt i bruk) gjennom `checkWorkflowContract` og `stepsAgainstReal` (`workflow-contract.test.mjs`); `node ops/ci/propose-ci.mjs` som barneprosess (`ci-proposal.test.mjs`). Falskt er kun det som er utenfor maskinen: GitHub Actions.
- **OP-15** (lockfil-/`.npmrc`-funn gjennom porten): midlertidig git-repo med base og hode per funnklasse kjørt gjennom `ops/ci/run-gates.mjs --only dependency-check` (`ops/ci/test/dependency-gate.test.mjs`), og gjennom skriptet direkte (`ops/evolution/test/dependency-check-supply.test.mjs`); legitimasjonsverdien finnes verken i tekst eller bevis.
- **Flytregisteret (SYS-INT):** SYS1a ligger på basen, så OP-14 og OP-15 er ført som `planned`-rader i `config/system/flows.json` (P2, `tenantProbe: false` med forklaring: byggeporter har ingen tenant-data). De er dekket av testene over, ikke av en `defineFlow`-fil (ekte api-/worker-prosesser er ikke relevante for byggeporter). De pinnede tallene i `modules/system/test/guard/flows.guard.test.ts` er oppdatert i samme commit: 78 rader, `plannedMax` 73, ny digest og `noTenantProbeIds` med OP-14/OP-15. Sammenslåing med del a og c (som fører OP-08..OP-13 i samme fil) gir tekstkonflikt og krever at digesten regnes ut på nytt (SHA-256 over de sorterte linjene `<id>|<prioritet>|<D>|<N>|<T>`).
- Ikke koblet i Actions (`BLOCKED_EXTERNAL`): alt over kjører i bygget og lokalt, ikke i GitHub.

## 13. `NOT VERIFIED` (ingenting under er kjørt)

GitHub Actions-kjøring av forslaget (alle tre jobber, `sha256sum -c` på en ekte runner, `$GITHUB_PATH`, `pnpm/action-setup` uten `version`); Windows-kjøringen av `windows-git-auth` via portkjøreren; `git_history`/`git_base_ref` slik en ekte `actions/checkout` med `fetch-depth: 0` gir dem; faktiske minutter; regelsett, kodeeier og påkrevde sjekker mot en ekte GitHub-konto; ombygging av `jarvis-age`-imaget; at pinnene fortsatt peker på samme commit (de er slått opp 2026-12-17).

## 14. Rollback

Pakken endrer ingen kjøretidsatferd: ingen migrasjon, ingen tabell, ingen rute, ingen flagg. Å fjerne den er å fjerne filene i `ops/ci`, `config/ci`, `ops/evolution/supply-files.ts`, de nye testene, `ci:gates`-skriptet i `package.json` og linjen i `.gitignore`, og å sette `ops/evolution/dependency-check.ts`, `ops/backup/age.Dockerfile` og `ops/security/check-containment.mjs` tilbake. Er forslaget tatt i bruk og skal rulles tilbake: legg tilbake `ci.yml` slik den var (`git log -- .github/workflows/ci.yml`) i en egen eier-PR; kontraktvakten feller da ikke, siden en uendret `ci.yml` er forslagets utgangspunkt (`current`).
