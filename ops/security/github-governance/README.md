# GitHub-styring: CODEOWNERS og regelsett (UTKAST, ikke aktivt)

WP-EV0 (HF2 EV-0, H2-0.1/C1). Dette er **utkast** som eieren (Platform Operator) kan slå på når han/hun vil. Ingenting her er aktivt, ingenting her er verifisert mot en ekte
GitHub-konto (`NOT VERIFIED`), og aktiveringen er en eier-handling utenfor koden (`BLOCKED_EXTERNAL`). Mappen ligger under `ops/security/` fordi `.github/` er en beskyttet sti
(E3): Jarvis kan ikke endre `.github/`, og utkastene kan derfor ikke aktiveres av Jarvis.

## Hva som ligger her

| Fil | Hva |
|---|---|
| `codeowners.mjs` | Generator: lager CODEOWNERS-utkastet fra de beskyttede stiene i det SIGNERTE manifestet (`config/evolution/constitution.v1.json`), så utkastet aldri kan avvike fra det kjøretiden beskytter. `--write` oppdaterer `CODEOWNERS.draft`. |
| `CODEOWNERS.draft` | Generert. Eier-plassholderen er `@PLATFORM-OPERATOR` - bytt den med din egen GitHub-bruker (eller et team) ved aktivering. |
| `ruleset-main.draft.json` | Regelsett for standardgrenen (`enforcement: disabled`): ingen sletting, ingen force-push, PR med kodeeier-review, kun to-forelder merge-commit, påkrevde CI-jobber. |

En test (`ops/security/test/github-governance.test.mjs`) sjekker at CODEOWNERS-utkastet er identisk med generatoren, at hver påkrevd sonde og hver beskyttet sti i manifestet dekkes,
at plassholderen er den eneste eieren, og at regelsettet krever nøyaktig CI-jobbene i `.github/workflows/ci.yml` og ikke tillater squash/rebase.

## Slik aktiverer du (eier-handling)

1. Kjør `node ops/security/github-governance/codeowners.mjs` og se over utdataene (eller bruk `CODEOWNERS.draft`).
2. Kopier utdataene til `.github/CODEOWNERS` i en egen eier-PR, og bytt `@PLATFORM-OPERATOR` med din bruker/team.
3. Importer `ruleset-main.draft.json` under Settings -> Rules -> Rulesets (Import a ruleset). Behold `enforcement: disabled` først; bruk `evaluate` hvis kontoen støtter det, og først
   deretter `active`.
4. Ta stilling til punktene under FØR du setter regelsettet til `active`.

## CI-porter og forslaget til `ci.yml` (WP-OPS2b; UTKAST, ikke aktivt)

Den ekte `.github/workflows/ci.yml` er **uendret** (`BLOCKED_EXTERNAL`: beskyttet sti, og Actions er av). Forslaget ligger i `ops/ci/ci.yml.proposed` og er `NOT VERIFIED` mot en ekte GitHub-konto. Fra WP-EV7 har det en
fjerde jobb, `supply-chain` (forsyningsportene), ved siden av `build-test`, `windows-git-auth` og `gitleaks`. `ruleset-main.draft.json` navngir bare jobbene i dagens `ci.yml` (testen krever det), så eierens adopsjons-PR må legge `supply-chain` inn i utkastet; `enforcement: disabled` står. Portene, tabellen over dem og rollback står i `docs/runbooks/WPOPS2B_CI_GATES.md`.
Rekkefølgen for eieren (alt er eier-handlinger; Jarvis gjør ingenting av dette):

1. `node ops/ci/propose-ci.mjs --check` skal si `current`. Se over forskjellen: `git diff --no-index .github/workflows/ci.yml ops/ci/ci.yml.proposed`.
2. Ta stilling til Actions-budsjettet (anslått tillegg per kjøring står i runbooken, §5; det er en estimert verdi, ikke målt) og til at `dependency-check` og `supply-risk` er blokkerende på PR.
3. Eier-PR med to-forelder merge-commit: kopier forslaget til `.github/workflows/ci.yml` og legg `{ "context": "supply-chain" }` inn i `ruleset-main.draft.json` i samme PR (testen er rød til det er gjort). Etter det sier `--check` `adopted`, og kontraktvakten validerer selve `ci.yml`.
4. Slå på Actions for repoet. Hvor og hva det heter i innstillingene er `unverified`: kontroller mot GitHubs gjeldende dokumentasjon. Se at `build-test`, `windows-git-auth`, `gitleaks` og `supply-chain` rapporterer.
5. FØRST DERETTER: kodeeier og regelsett etter «Slik aktiverer du» over, med `enforcement: disabled` først. `supply-chain` må være påkrevd, ellers kan en PR merges mens forsyningsportene er røde.

Forbehold som hører til denne endringen: (a) `dependency-check` er en blokkerende port på PR, og en bevisst avhengighetsendring gjør `supply-chain` rød. Med `bypass_actors: []` og én eier kan du låse seg ute: velg en bypass-aktør FØR
regelsettet settes til `active`. (b) `gitleaks`-porten tolererer to kjente funn på andre grener enn `main` (ratchet 2) til `.gitleaksignore` er ført; den kan ikke strammes før det. (c) Å kopiere forslaget til `.github/` er en endring av en
beskyttet sti; Evolution-motoren kan aldri gjøre den (E3).

## Fallgruver og forbehold (les før aktivering)

- **En enkelt eier kan låse seg ute.** GitHub lar ikke forfatteren godkjenne sin egen PR. Med `require_code_owner_review` og én eneste kodeeier må en ANNEN godkjenner finnes, eller du
  må legge til en bypass-aktør (repo-admin, `pull_request`-modus) i `bypass_actors`. Utkastet har bevisst `bypass_actors: []`: dette er en eierbeslutning, ikke noe koden velger.
- **Actions er av på det nye repoet** (se PROJECT_STATUS). De påkrevde jobbene (`build-test`, `windows-git-auth`, `gitleaks`, og `supply-chain` etter adopsjon) rapporterer ikke før Actions er på, og PR-er blir da
  umulige å merge. Slå på Actions først, eller fjern regelen `required_status_checks`.
- **Merge-protokollen** (CLAUDE.md) krever to-forelder merge-commit: derfor ingen `required_linear_history`, og `allowed_merge_methods` er kun `merge`.
- **Uverifiserte feltnavn og plan-avhengighet** (`unverified`): `allowed_merge_methods`, `~DEFAULT_BRANCH`, `evaluate`-modus og om regelsett/kodeeier-krav er tilgjengelig på din
  kontotype og for dette repoet må kontrolleres mot GitHubs gjeldende dokumentasjon. «Restrict file paths» (push-regelsett) er trolig kun for organisasjoner og er ikke med.
- **CODEOWNERS er grovere enn kodelaget (A-I5):** manifestets prefiks uten skråstrek (`.env`) blir `/.env*` kun i roten, og `.git/`, `.claude/` og `.husky/` er forankret i roten, mens kodelaget (`policy.ts`) dekker `.env*`, `.git`, `.claude` og `.husky` på ALLE nivåer. En nestet `.env.local` krever altså ikke kodeeier-review hos GitHub, men er E3 for Evolution-motoren.
- **Omdøping og symlink (UVERIFISERT mot GitHub):** CODEOWNERS matcher stien slik GitHub ser den i PR-en; hvordan GitHub behandler kilden til en omdøping og en symlink som erstatter en beskyttet katalog er ikke kontrollert her. Motoren er derfor ikke avhengig av det: kodelaget klassifiserer en Evolution-diff med `git diff --no-renames --no-ext-diff --ignore-submodules=none --no-relative --raw -z` (begge sider av en omdøping, modus 120000/160000 = E3), se `modules/self-modification/src/evolution/diff-paths.ts`.
- **CODEOWNERS beskytter ikke mot en eier som godkjenner selv** - det flytter bare kontrollen til GitHub, utenfor Jarvis. Selve sikkerheten (E3: motoren kan aldri endre disse stiene) ligger
  fortsatt i koden (`modules/self-modification`) og i den signerte konstitusjonen; dette er et ekstra, uavhengig lag.
- Utkastet inneholder ingen personnavn, adresser eller kontaktinfo; legg heller ikke slikt inn i `CODEOWNERS` ut over GitHub-brukeren/teamet du velger selv.
