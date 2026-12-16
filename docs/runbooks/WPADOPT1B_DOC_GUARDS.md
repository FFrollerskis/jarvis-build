# WP-ADOPT1b: mekaniske dokumentvakter for adopsjonen (D-523) og de delte registrene, og PGA-ENFORCE

**Status (2026-12-16): BYGGET OG TESTET I BYGGEMILJØET (kun tekstlesende tester: ingen database, ingen nettverk, ingen PDF) - IKKE MERGET, IKKE KJØRT I CI, IKKE KJØRT PÅ NAS-en, INGENTING ER `VERIFIED`.**
Beslutning: D-527 (forslag i byggerapporten; lead fører den, denne grenen rører ikke `DECISIONS_AND_ASSUMPTIONS.md`). Branch `claude/wp-adopt1b-guards`. `CORE_DEPENDENCY_DECISION_REQUIRED=false` (ingen leverandør, ingen connector; D-64 er uberørt).
Migrasjon: **ingen**. Flagg/`SERVICE_ENV`: **ingen**. Tabeller og data: **ingen**. Kjøretidsatferd: **uendret** (den ene kodefilen som er rørt er feilkode-registeret, §6). Ingen ny avhengighet, ingen endring under `.github/`.
Pakken endrer ingen regel: den gjør det vanskelig å endre en regel, en id eller et tall UTEN at noen merker det (adopsjonen D-523 lovet at ingen regel erstattes; før denne pakken sto løftet bare i prosa).
Statusord: BYGGET OG TESTET (kommandoutdata i §8) / DEFERRED (§9) / NOT VERIFIED (§10).

## 1. Hva dette er (og ikke er)

- Syv testfiler med felles hjelpebibliotek (`modules/core/test/adopt1b-*.test.ts` og `modules/core/test/fixtures/adopt1b-*.ts`) som **leser** dokumentene og feller når BETYDNINGEN endres: en regel, en status, en id, et tall som ikke stemmer med tellingen.
  De feller ikke på en rettet skrivefeil i tekst som ikke er pinnet. Vaktene skriver aldri til dokumentene; lead fører dem.
- En liten endring i `packages/contracts/test/program-index-fix1-rules.test.ts` (testen «alle seks planene» krever nå seks, ikke «minst én») og PGA-ENFORCE (§6: programindeksen er ført, én feilkode registrert).
- Det er **ikke** et krav til innholdet i planene eller en erstatning for noen regel. Registeret `docs/PROGRAM_CONFLICTS.md` er fortsatt «ikke et krav»; vakten gjør det bare vanskelig å la det råtne.

## 2. Vaktene og hva de feller

| Vakt | Testfil (bibliotek) | Feller når |
| --- | --- | --- |
| 1. Regelvakt | `adopt1b-rules-pin.test.ts` (`adopt1b-rules-lib.ts`) | SHA-256 av en festet tekst endres: CLAUDE.md «Ufravikelige regler» (regel 1-12, hele seksjonen, også et tillegg som regel 13), ADR-001 §2.1, CLAUDE.md-setningen «Regel 1-12 og ADR-001 §2.1 er UENDRET: … (Q-86 pkt 2).», eierens ordrette svar i ADR-001 §7.1, ADR-001 §7.3 (nivå 1 og 2 «uendret» og presisering (a) og (b)), og HVERT av punktene i ADR-001 §7.6 (endret, slettet eller et nytt punkt). Feller også når D-523, ADR-001 §7.1 og Q-86 ikke lenger er enige (D-523 mister «ingen regel erstattes» eller eierens ordrette svar; Q-86 pkt 2 merkes besvart eller flyttes ut av «Åpne spørsmål»), eller CLAUDE.md mister adopsjonspekerne. |
| 2. Manifest- og planvakt | `adopt1b-plan-manifest.test.ts` (`adopt1b-manifest-lib.ts`) og `program-index-fix1-rules.test.ts` | `config/program/manifest.json` har ikke NØYAKTIG HF1-HF6, alle `ACTIVE` med `decision_ref` D-523 (raden finnes og heter adopsjonen), versjon og domene som ADR-001 §7.2, høyst én `ACTIVE` per domene, en gammel masterplan eller et duplikat, `guard.mode` annet enn `report`, eller utgaven (plan, versjon, domene og SHA-256 av eierens PDF i §7.2) er en annen enn den pinnede. PDF-ene sjekkes bare for FORMAT (64 hex-tegn, unike); de ligger ikke i repoet. |
| 3. Konfliktregister | `adopt1b-program-conflicts.test.ts` (`adopt1b-conflicts-lib.ts`) | `docs/PROGRAM_CONFLICTS.md`: et felt av de åtte mangler, har feil navn eller rekkefølge; en status utenfor den lukkede listen; en id som gjentas eller hopper; en rad i feil plangruppe; §6 (status-, plan- og punktlistene) er ulik tellingen; en OPEN_OWNER-rad som Q-114 ikke nevner, eller et Q-114-punkt som peker på en annen rad; en D-, Q-, JARVIS- eller PCF-id, komponent-id eller filsti som ikke finnes. Tallene telles PÅ NYTT (aldri et hardkodet tall). |
| 4a-b. Id- og tellervakt | `adopt1b-register-ids.test.ts` (`adopt1b-registers-lib.ts`) | D-, Q- og JARVIS-id-er er ikke unike eller stigende (D fra D-400, JARVIS overalt, «Åpne spørsmål» nyeste først fra Q-100); et hull som ikke er oppgitt som «reservert» i PROJECT_STATUS; tellerlinjen («siste D-…, Q-…, JARVIS-…») eller ledgerens tittel er ulik høyeste id; «Regel (n)»-etikettene i en D-rad er ikke sammenhengende. Samme slags telling for OWNER_ACTIONS (N-, L-, E-id-er, «<tall> EIER-punkter» mot tabellen, «n totalt», «§n: Nx til Ny»), lukkingsmatrisen (seksjonsnummer, «§n bølge w», radetiketter mot runbooken) og tabellform (like mange celler som overskriftsraden). D-166 (to rader) og D-492 til D-494 (aldri brukt) er NAVNGITTE historiske unntak. |
| 4c. VERIFIED | `adopt1b-verified-claims.test.ts` | En PÅSTAND om `VERIFIED` (statuscelle, eller «<noe> er/blir/var VERIFIED») uten `docs/evidence/` eller en https-lenke i samme linje, i funnregisteret, OWNER_ACTIONS, PROJECT_STATUS, PROGRAM_CONFLICTS, CLOSURE_MATRIX, CLAUDE.md og D-rader fra D-496; et statusord utenfor ordforrådet; en VERIFIED-rad uten artefakt i «Runtime-bevis»; en CODE_FIXED-rad uten kodebevis; at ærlighetslinjen «Ingenting er `VERIFIED`» i PROJECT_STATUS forsvinner. «Ingenting er VERIFIED», «NOT VERIFIED» og «ikke VERIFIED» er alltid lov. |
| 4d. Eierpunkter | `adopt1b-owner-points.test.ts` | Et `[eier]`-punkt i Q-114, Q-115, Q-117 eller Q-118 som ikke står i en OWNER_ACTIONS-rad med N- eller E-id (Q-114: ikke på en PCF-rad); merkene `[eier]`/`[lead-avgjort (D-497)]` og statuscellen («Eierens: pkt …») sier to ulike ting; punktene er ikke nummerert 1 til n; en NY Q-rad (fra Q-114) med slike merker står ikke i listen `OWNER_POINT_ROWS`; runbook-kryssreferansen «`enforce` avgjøres i Q-115 pkt 1» er borte. |
| 4e. Bannerpekere | `adopt1b-banner-pointers.test.ts` | Bannerpekeren (setningen om at planene HF1-HF6 rangeres over dokumentet og at strengeste sikkerhetsregel vinner fortsatt) mangler eller er endret i de første 16 linjene av CANONICAL_SPEC, SECURITY_MODEL, INTEGRATIONS, DEPLOYMENT_STRATEGY, VOICE_ARCHITECTURE eller MEMORY_ARCHITECTURE; en annen markdown-fil kopierer den gamle formuleringen om hierarkiet uten pekeren; ADR-001 mister §7.3 eller §2.1; D-523 mangler. |

Feilmeldingene er på norsk og sier hva som er galt og hva man gjør. Regelvakten sier alltid at en endring krever **eierens NAVNGITTE D-beslutning** (ADR-001 §2.1; Q-86 pkt 2) og hvordan pinnen oppdateres (§3).

## 3. Slik endrer du en pinne (kun etter eierens navngitte D-beslutning)

Å endre en pinne er å erstatte en regel. Det er ikke en vanlig docs-endring, selv om testen lar seg gjøre grønn.

1. Eieren navngir regelen (eller planutgaven) som skal vike i en D-beslutning (ADR-001 §2.1; Q-86 pkt 2). Uten den: ikke endre teksten og ikke endre pinnen.
2. Endre dokumentteksten og pinnen i **samme commit** som D-raden.
3. Skriv ut gjeldende hasher (leser bare):
   ```
   node --experimental-transform-types --no-warnings -e "Promise.all([import('./modules/core/test/fixtures/adopt1b-rules-lib.ts'), import('./modules/core/test/fixtures/adopt1b-doc-lib.ts')]).then(([r, d]) => console.log(JSON.stringify(r.currentPins(d.loadEnv()), null, 2)))"
   ```
   eller les «faktisk <hash>» i testmeldingen. Lim inn i `PINS` i `adopt1b-rules-pin.test.ts` (for §7.6: ett punkt per oppføring; et slettet punkt fjernes fra listen).
4. Planutgaver (`PINNED_EDITIONS` i `adopt1b-plan-manifest.test.ts`) oppdateres på samme måte når en ny utgave adopteres (ADR-001 §7.2).
5. Begrunn endringen i D-raden: hvilken pinne, hvorfor, og at eieren har navngitt den.

Å slå på `guard.mode` = `enforce` er IKKE en regelendring, men et eget valg som lead tar (D-497; Q-115 pkt 1): da oppdateres `adopt1b-plan-manifest.test.ts` (krever `report`) og D-raden i samme commit.

## 4. Slik holder du registrene i takt (rutinen som holder vaktene grønne)

Lead fører registrene; vaktene teller PÅ NYTT og feller når to steder sier ulike ting. Flytt alltid begge steder i **samme PR**:

| Du gjør | Du flytter også |
| --- | --- |
| Ny D-rad | tellerlinjen i PROJECT_STATUS («siste D-…»; en id som er tatt av en pakke under arbeid, men ikke ført, står som «reservert») |
| Ny Q-rad | «siste Q-…» (og «reservert»); har raden `[eier]`-punkter: legg raden til `OWNER_POINT_ROWS` i `adopt1b-registers-lib.ts` og sitér hvert `[eier]`-punkt i en OWNER_ACTIONS-rad med N- eller E-id |
| Ny JARVIS-rad | «siste JARVIS-…» i PROJECT_STATUS og tittelen «JARVIS-001 … JARVIS-N» i funnregisteret |
| Ny rad i OWNER_ACTIONS | N-/L-/E-id uten hull; «<tall> EIER-punkter» i overskriften; «n totalt» og «§n: Nx til Ny og <tall> EIER-punkter» i PROJECT_STATUS |
| Ny bølge i lukkingsmatrisen | seksjonsnummer uten hull; «§n bølge w» i PROJECT_STATUS; radetikettene må finnes i pakkens runbook |
| Ny PCF-rad eller ny status | åtte felt i fast rekkefølge; §6 (status-tabell, plan-tabell og punktlistene); Q-114 for en OPEN_OWNER-rad |
| En påstand om `VERIFIED` | `docs/evidence/…` eller en https-lenke i samme linje (ellers: ikke skriv den) |
| En tabellrad | like mange celler som overskriftsraden (en uescapet `|` i en celle teller som en ekstra celle) |

## 5. Selvtester og mutanter

- Hver vakt har selvtester som ødelegger en kopi av dokumentene i minnet og krever at vakten feller (en vakt som aldri feller noe er vakuøs). Hjelperne i `adopt1b-doc-lib.ts` feiler høyt når selvtesten ikke ville ha endret noe: `mutate` og `mapLine` kaster hvis stedet ikke finnes eller er flertydig, `mapWhere`, `mapAt` og `editMatch` kaster dessuten hvis endringen ikke ga noen forskjell, og `prepend` legger en linje først i kopien.
- **Selvtestene finner stedene sine ut fra struktur** (de to høyeste id-ene, første OPEN_OWNER-rad, tabellraden til en plan, siste rad) og legger tellerlinjer FØRST i en kopi (vaktene bruker første treff). Bare tekst som selv er pinnet (regel 2, §2.1, §7.3 (a) og (b), banner-setningen) brukes som ordrett anker. Slik gjør en vanlig oppdatering av PROJECT_STATUS, funnregisteret, OPEN_QUESTIONS eller PROGRAM_CONFLICTS ikke selvtestene røde.
- **Mutantkjøring (bygger, utenfor repoet):** 93 mutanter, hver gjenopprettet byte-identisk: de 28 fra ADOPT1-reviewen, de 49 fra DOCW7-reviewen og 16 egne. Resultat: **73 drepte** (alle 28 fra ADOPT1; to av dem, §7.3(a) reversert og lukkingsmatrisens fase 0-rad uten «Bygget»-cellen, ble drept først etter at §7.3-pinnen og tabellform-vakten ble lagt til), **20 overlevde**: 18 forklart (§9: tall fra eksterne kjøringer, konstanter og prosa som hører hjemme i kode eller i et eksternt system) og 2 egne som med vilje IKKE er pinnet (§7.3 presisering (c) og nivå 4; de viser at vaktene ikke fryser mer enn nødvendig). Listen (ID til drepende test) står i byggerapporten, ikke i repoet.
- Pinnene fester bare det pakken pekte på. ADR-001 §7.3 er festet kun for nivå 1 og 2 («uendret») og presisering (a) og (b) (en plan overstyrer ingen D-beslutning og ingen av regel 1-12; §2.1 gjelder uendret); presisering (c), nivå 3 til 7 og resten av seksjonen er leads tolkning og er IKKE frosset.

## 6. PGA-ENFORCE

`PROGRAM_INDEX_MODE=enforce pnpm exec vitest run packages/contracts/test/program-index-repo.test.ts packages/contracts/test/error-codes.test.ts`: **før 2 røde (32 grønne), etter 34/34 grønne.** `guard.mode` står fortsatt `report` (å bytte er leads valg, Q-115 pkt 1).

- (ii) Kodedrift: årsaksstrengen `constitution_min_version_invalid` (brukt i `modules/self-modification/src/constitution.ts` og `apps/api/src/ev0-boot.ts`) er ført som `legacy`-tilordning under `SECURITY.CONSTITUTION_NOT_VERIFIED` i `packages/contracts/src/error-codes.ts`, og beskrivelsen er utvidet med at terskelen `JARVIS_CONSTITUTION_MIN_VERSION` kan være feilskrevet. Ingen atferdsendring.
- (i) Baseline-ratchet: `report` ga 36 funn på `main` (ikke 37: MC4b og MC5b hadde allerede ført to fingeravtrykk), og baseline vokser aldri (`BASELINE_ORIGIN` er tom og fryst; vekst er rød i begge moduser), så ingen funn ble baselinet. Alle 36 er rettet ved å føre eierskap i `config/program/components/`: 5 kontraktfiler (core.contracts 0.16.0 til 0.17.0), 4 fingeravtrykk (ev.safety-constitution, ev.self-model, ua.business, ua.growth; `fingerprint --bump minor --write`), 2 uådekkede kataloger (nye komponenter `mc.empire-core` og `ex.expertise-core`), 10 migrasjoner uten eier og 7 uten kvittering (149, 153, 154, 160, 161, 170 til 173, 290), 7 tabeller uten eier (core.identity: business_units, org_lifecycle_events, identity_provider_links, oidc_login_attempts; core.tool-gateway: platform_secret_registry, platform_rotation_policy, platform_secret_audit) og 1 udeklarert arbeidsområdeavhengighet (core.provider-adapters til core.contracts). `report` gir nå 0 funn (82 komponenter, alle tabeller, kataloger og migrasjoner har eier).
- Ikke avgjort her (leads valg): hvilken komponent som BØR eie `platform_*`-tabellene (de ligger hos core.tool-gateway fordi dens migrasjoner 153/154 og 172/173 hører sammen; en egen hvelv-komponent er et alternativ), og navnene og planfamiliene til de to nye komponentene.

## 7. Flagg, data, autoritet, kobling og flytest

Flagg: ingen. Tabeller og migrasjoner: ingen. Konfigurasjon: ingen ny. Autoritetsmodell: ingen (vaktene er skrivebeskyttede testfiler; de gir ingen kjøretidsrett og endrer ingen rett). Ingen kjøretidskode kaller vaktene. Kobling og flytest (BUILDER_COMMON §7): **ikke aktuelt** (pakken har ingen kjøretidsatferd; programindeksen er data som leses av `program-index`-verktøyet, ikke av noe kjøretidsløp). Vaktene ligger i `modules/core/test/` og kjøres av den vanlige testkjøringen; ingen CI-endring.

## 8. Verifisering (byggemiljøet; ikke NAS)

```
# som OS-bruker postgres, høyst 2 arbeidere, fra repoets rot
pnpm exec vitest run --maxWorkers=2 modules/core/test/adopt1b-*.test.ts packages/contracts/test/program-index-fix1-rules.test.ts modules/core/test/d398-doc-banners.test.ts modules/situations/test/d398-no-raw-nul.test.ts modules/core/test/wpj-closure-matrix.test.ts modules/core/test/wpjx0-matrix.test.ts ops/evolution/test/project-status-block.test.mjs modules/self-modification/test/ev0-status-block.test.ts modules/self-modification/test/ev0-status-block-hardening.test.ts
pnpm exec vitest run --maxWorkers=2 packages/contracts/test/program-index-*.test.ts packages/contracts/test/error-codes.test.ts
PROGRAM_INDEX_MODE=enforce pnpm exec vitest run packages/contracts/test/program-index-repo.test.ts packages/contracts/test/error-codes.test.ts
node --experimental-transform-types packages/contracts/scripts/program-index.ts report
pnpm --filter @jarvis/contracts typecheck && pnpm check:containment
```

Resultat ved bygging (2026-12-16): 15 filer / 322 tester grønne (de syv vaktene 102, `program-index-fix1-rules` 46, resten dokumentlesende naboer); `program-index-*` pluss `error-codes` 16 filer / 508 tester; `enforce` 34/34; `report`: 0 funn, dom OK; typecheck, eslint på de rørte filene og `check:containment` rene; gitleaks over grenens diff: ingen funn. Hele `packages/contracts/test` var grønn (63 filer / 2462 tester) etter PGA-ENFORCE-commiten.

## 9. Kjente grenser og DEFERRED

- **Ikke mekanisk festet (bevisst):** tall hentet fra eksterne kjøringer (antall tester, «FULL c1-c5»), fristene og lengdene som er gjentatt fra kode i andre pakker (nedkjøling, nøkkellengde, antall custodians), commit-SHA-er og PR-numre i prosa, påstander om git-historikk, og et statusbytte INNENFOR ordforrådet når beviscellene står (f.eks. DEFERRED til CODE_FIXED; vakten krever bevisceller, ikke at påstanden er sann). De ligger i kode eller i et eksternt system som har sin egen test; å gjenta dem i en dokumentvakt ville bare frosset prosa. Forklart per mutant i byggerapporten.
- **Frosne kopier i selvtestene:** de ordrette ankrene (regel 2, §2.1, §7.3 (a) og (b), banner-setningen) er teksten som er pinnet; endres de, endres selvtesten sammen med pinnen (§3).
- **DEFERRED:** tellegulvene i `program-index-repo.test.ts` (182 tabeller, 121 migrasjoner, 37 kataloger, 76 komponenter) er ikke hevet til dagens 211, 141, 40 og 82; `pending_work`-oppføringene (WP-S1 hos core.identity, WP-T1 hos core.tool-gateway) er uendret og kan være foreldet; funntallene og komponenttallene for programindeksen i `docs/PROJECT_STATUS.md` (37 og 36 funn, 80 komponenter) og i funnregisteret (JARVIS-125, -148 og -166) er foreldet etter PGA-ENFORCE og må føres av lead.

## 10. NOT VERIFIED og handlinger for eier og lead

- NOT VERIFIED: ingenting av dette er kjørt i CI, på NAS-en eller merget; vaktene er bare kjørt i byggemiljøet. Eieren kan ikke «verifisere» pakken på NAS-en (ingen kjøretidsatferd); det som gjenstår er CI-kjøringen (`build-test`) og den uavhengige reviewen.
- Lead: føre D-527 (forslag i byggerapporten), flytte tellerne og radene som følger av pakken (siste D, «Under arbeid»), oppdatere funnregisteret (JARVIS-125, -148, -166), vurdere om `guard.mode` skal bli `enforce` (Q-115 pkt 1; baseline er tom og `report` gir 0 funn), og regenerere fingeravtrykket for `ev.safety-constitution` (`node --experimental-transform-types packages/contracts/scripts/program-index.ts fingerprint ev.safety-constitution --write --bump minor`) etter at signeringen i EV0-PR-en har endret `config/evolution/constitution.v1.json`.
- Eier: ingen handling (ingen regel er endret, ingen nøkkel eller godkjenning trengs).

## 11. Tilbakerulling

Fjern de sju testfilene og bibliotekene (`git revert` av commitene i grenen, eller slett `modules/core/test/adopt1b-*.test.ts` og `modules/core/test/fixtures/adopt1b-*.ts`) og tilbakestill `program-index-fix1-rules.test.ts`. PGA-ENFORCE tilbakestilles ved å tilbakestille endringene i `config/program/components/` og feilkode-oppføringen i `packages/contracts/src/error-codes.ts`. Ingen data, ingen migrasjon og ingen konfigurasjon å rydde.
