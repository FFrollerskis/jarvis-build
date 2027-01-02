# WP-EV8: utgivelsesregister, trinnmaskin og utfører på verten

**Status:** registeret (del a) og utføreren på verten (del b) er bygget og koblet, bak `JARVIS_EV_RELEASE_PLANE` (**AV som standard** og da identisk med før). Utføreren er **kun eierkjørt**: ingenting ruller ut, merger eller ruller tilbake av seg selv, og selvendring er fortsatt frosset (D-397). Testet med en falsk `docker` og ekte git-repo og filer; `NOT VERIFIED` mot ekte Docker og en ekte utrulling på eierens PC/NAS (D-550).

Registeret holder rede på utgivelsen av en commit gjennom trinnene `shadow -> staging -> canary -> full`: reglene for neste trinn, budsjettet for utrullinger, manifestene (image-id-er, konfig-hash, migrasjonshode), hvilken versjon som er **sist kjent god** (LKG), og en append-only, hash-kjedet logg. Utføreren (`ops/release/`) gjør det fysiske: bygger, ruller ut, helsesjekker og ruller tilbake, og skriver utfallet i registeret.

## 1. Hva er koblet, og hva er ikke

| Del | Status |
|---|---|
| Lager: migrasjon 288 (`release_runs`, `release_events`, `release_manifests`), klasse GLOBAL; runtime-rollen har bare `SELECT`, kun admin skriver; append-only, hash-kjede og trinnmaskin håndheves også av databasen | `WIRED` |
| Regler: `release-register.ts` (rene regler), `release-store.ts` (lesing), `release-writer.ts` (skriving) og `release-gate.ts` (`decideRelease`, eneste regelmotor), i den E3-beskyttede mappen `modules/self-modification/src/evolution/` | `WIRED` gjennom CLI-en |
| Felles endringsfrys `packages/contracts/src/change-freeze.ts`, brukt av porten og av verdikretsløpet | `WIRED` |
| Eier-CLI `apps/api/src/release-{cli,main}.ts` og `ops/nas/release.sh` (den eneste skriveveien; `check:containment` holder den ute av api- og worker-prosessen) | `WIRED` |
| EV-8-delen i Evolusjon-senteret (kun lesing: siste utgivelser, trinn, brukt budsjett, LKG, frys) | `WIRED` med flagget og `JARVIS_CONTROL_CENTER_EVOLUTION=on` |
| Utfører på verten `ops/release/` (`release-exec.sh`/`.ps1`/`.mjs`): `status`, `baseline`, `deploy --stage canary\|full`, `rollback`; skriver kun gjennom CLI-en over | `WIRED` (kun eierens terminal; `check:containment` nekter enhver referanse til den fra kode, compose, workflows og planlagte jobber) |
| Last-known-good-manifestet (image-id-er, HMAC av oppsettet, migrasjonshode) i registeret (følger med i `jarvis`-dumpen i backup-settet) og som lokal kopi på verten | `WIRED` |
| Off-site-kopi | `DEFERRED` for image-ene; LKG følger backup-settet når et off-site-mål er konfigurert, ellers rapporterer utføreren `OFFSITE_NOT_CONFIGURED` |
| Signert E2-godkjenning av en utgivelse | `DEFERRED` (`approval_flow_not_wired`): E2 kan planlegges, men aldri gå videre (§6) |
| Automatisk (uovervåket) utrulling, merge og tilbakerulling, trafikkdeling, tenant-canary, sky-utrulling | `DEFERRED` |
| Kontraktfasen (brytende migrasjoner) i utføreren | `DEFERRED`: egen, manuell utgivelse (§5.5) |
| Automatisk gjenoppretting av en ødelagt kjede, krav om nyeste suiteversjon og eget sikkerhetsgulv i eval-beviset | `DEFERRED` |
| Selvreparasjon (EV9) og recovery controller (EV20) | Ikke i denne pakken |

`staging` og `canary` er trinn i registeret, ikke egne miljøer. Utføreren ruller ut `canary` og `full` til den ene stacken på verten (canary = «prøvd her og registrert sunn», ikke en andel av trafikken); `staging` gjør du selv.

## 2. Reglene som håndheves av registeret

- **Trinn:** `shadow -> staging -> canary -> full`, aldri hopp (håndheves i koden og av en databasetrigger). `advance` krever `--to <trinn>`, og trinnet må være det NESTE: et feil trinn avslås, så samme kommando to ganger flytter aldri to trinn.
- **Klasse:** E0-E2 i registeret; E3 avvises. Klassen kan aldri ligge under typens gulv (`prompt`, `personality`, `routing` minst E1; `schema`, `dependency`, `credential`, `network`, `protected-adjacent` minst E2; `config` og `code` kan være E0), og en commit kan aldri få **lavere** klasse enn en tidligere utgivelse av den (også en forlatt eller tilbakerullet).
- **Én åpen utgivelse per commit:** `plan` avslår en ny utgivelse mens en annen av samme commit står åpen (ikke `full`, ikke forlatt, ikke stoppet av en tilbakerulling).
- **E2 går aldri videre:** det finnes ingen trygg vei til å lage et signert godkjenningsobjekt for en utgivelse. `--confirm` godkjenner aldri E2.
- **Review:** alt over E0 krever en referanse til en uavhengig review (`--review pr-170`). Den er **attestert av deg**, ikke verifisert av registeret.
- **Eval-bevis:** en eval-lab-sammenligning (`evc_…`) i **gullstandardsuiten** som er bedømt `pass`, der begge kjøringer er `completed`, der kandidatkjøringens `request_id` er `rel:<40-tegns sha>` eller `rel:<sha>:<noe>`, og der kandidatens målte kvalitet er **minst 0,8** (et FORSLAG til gulv; du justerer det i kode med beslutning). Mangler målingen, avslås beviset. Har **noen** bedømt sammenligning bundet til samme commit (uansett suffiks) endt i `regression` eller `rejected_security`, godtas ingen bevis for den commiten. Samme sammenligning kan ikke brukes av to utgivelser.
  Beviset er **eierens attestasjon**: eval-laben kjører en modell, ikke kandidatcommitens kode, og app-rollen (kjøretidsrollen) kan skrive eval-tabellene. Det er derfor aldri sterkere enn at ingen annen skriver i dem.
- **Last-known-good:** det må finnes en annen commit enn kandidaten med en sunn LKG-dom, uten senere dom som ikke er sunn og uten senere tilbakerulling, og manifestets digest må stemme med hendelsen i kjeden (et endret manifest teller ikke). Uten LKG går ingen utgivelse videre.
  - Fra en utgivelse (`--release`): den må stå i `full`, ha en **autorisert** registrert utrulling til `full`, og dommen må være `healthy`.
  - Uten `--release` (grunnlinje): bare når det ikke finnes noen LKG, eller commiten er den gjeldende LKG-en. Ellers kreves `--manual-baseline`, som lagres i kjeden. En grunnlinje vises i `status` og senteret som **attestert av eier, ikke gått gjennom trinnene**. En tilbakerullet commit, eller en med åpen utgivelse, avslås alltid.
- **Endringsfrys (ukjent = frys):** åpen hendelse, manglende observerbarhet (minst ett **grunnmål** må være målt), SLO-brudd (også på et utvidet mål), kill switch, eller noen av disse uleselige. I tillegg en uverifisert konstitusjon. Signalene måles rett før registreringen, **ikke** inne i registerlåsen: noe som endrer seg i det korte vinduet imellom, ses ikke (`DEFERRED`).
- **Utvidede tjenestemål** (`JARVIS_EV_SLO_EXTENDED=on`, se `WPEV2_SLO.md`): CLI-en bygger SLO-rapporten med samme komponering som api-et (`createConfiguredSloReportProvider`), så CLI-en og EV-8-delen i senteret fryser på de samme målene. Et brudd på et utvidet mål (hjerteslag, integrasjoner, minne-uttrekk) gir `slo_breached`. De utvidede målene teller **aldri alene** som observerbarhet. Feiler lesingen av et hvilket som helst tjenestemål (også et grunnmål) mens flagget er på, regnes observerbarheten som manglende (`observability_missing`), aldri som «ingen brudd», i CLI-en, i senteret og i verdikretsløpets beredskapskrav «Change freeze er av». Hjerteslag leses bare med `JARVIS_WORKER_REGISTRY=on`, og vellykkede utfall (kostnadsdrift; påvirker ikke frysen) bare med `JARVIS_EV_OUTCOME_LEDGER=on`. Av (standard): rapporten og frysen er som før.
- **Budsjett:** grensene kommer kun fra den **verifiserte** konstitusjonen (utrullinger pr. hel UTC-time og pr. UTC-døgn, samt auto-merge E1 pr. døgn; utgivelsen som vurderes teller ikke mot seg selv i auto-merge-tallet). `canary` og `full` bruker én plass hver pr. utgivelse; en registrert, ikke autorisert utrulling bruker også en plass. Porten vurderer budsjettet ved **alle** trinnskifter: er det brukt opp, står også `shadow -> staging` stille. Med én utrulling i timen går derfor `canary -> full` tidligst i neste UTC-time.
- **Canary:** for `prompt`, `personality`, `routing` og alt over E0 kreves en autorisert canary-utrulling **og** en sunn dom for utgivelsen registrert etter den, før `full`.
- **Helse:** en dom som ikke er `healthy` for commiten stopper trinnskiftet, også om den ble registrert uten `--release` eller før utgivelsen ble planlagt. Den oppheves bare av en senere sunn dom **på utgivelsen**.
- **Tilbakerulling gjelder commiten:** en tilbakerulling av en hvilken som helst utgivelse av samme commit, registrert etter at utgivelsen ble planlagt, stopper den (`advance` og LKG). En senere planlagt utgivelse er et nytt forsøk, og bare en slik som når `full` kan gjøre commiten til LKG igjen.
- **Forlating:** `record abandon` lukker en utgivelse **uten** å merke commiten som dårlig. Den er bare mulig uten registrert `canary`- eller `full`-utrulling og før trinn `full`. En forlatt utgivelse går aldri videre.
- **Utrulling på en utgivelse som er tilbakerullet eller forlatt** registreres, men er **ikke autorisert** og teller ikke som canary-evidens (en `canary`- eller `full`-utrulling bruker fortsatt en budsjettplass). Med `--gated` (utføreren) skrives ingen utrullingsrad for et avslag; et avslag skrives i kjeden som avslag.
- **Kjeden:** endrede eller fjernede hendelser og manifester oppdages, og da går ingen trinnskifter. Det finnes ingen automatisk gjenoppretting: finn årsaken (hvem har hatt admin-tilgang til basen?) og ikke rediger radene for hånd. Gjenoppretting fra backup er en egen, manuell avgjørelse (`DEFERRED`).
- **Sporbarhet:** hver hendelse bærer person-id (aktør), tenant-id og en økt-id (`cli-release-…`). Registeret er globalt og append-only; disse id-ene fjernes ikke av sletting.

## 3. Aktivering (eieren)

1. Kjør migrasjonene (288 følger med i det vanlige migreringssteget).
2. Signer konstitusjonen: følg `EV0_CONSTITUTION_SIGNING.md` (manifestet, `constitution.v1.sig` og `constitution.pub.pem` i repoet via en eier-PR), fest `JARVIS_CONSTITUTION_PUBKEY_SHA256` og `JARVIS_CONSTITUTION_MIN_VERSION` i `.env`, og bygg api-imaget på nytt (`config/` kopieres inn i imaget). Uten dette kan alt leses, men **hvert** trinnskifte nektes (`freeze:constitution_unverified`).
3. Sett `JARVIS_EV_RELEASE_PLANE=on` i `.env` og start api på nytt. `on` er på; usatt, tom eller `off` er av; alt annet stopper api-oppstarten (`release_plane_flag_invalid_refusing_to_start`) og gir exit 2 i CLI-en.
4. Vil du se EV-8-delen i senteret, må også `JARVIS_CONTROL_CENTER_EVOLUTION=on` være satt.
5. Eval-laben må være i bruk (`JARVIS_EV_EVAL_RUNS=on`, se `WPEV4_EVAL_LAB.md`), og gullstandarden må ha **minst 20 oppgaver** som begge kjøringene faktisk får svar på. Færre gir alltid dommen `insufficient_data`, og ingen utgivelse går videre (`eval_not_passed`).
6. Bruker du de utvidede tjenestemålene: `JARVIS_EV_SLO_EXTENDED` (og `JARVIS_WORKER_REGISTRY`/`JARVIS_EV_OUTCOME_LEDGER` om de er på) må nå **både** `api` og `migrate`, for `ops/nas/release.sh` og utføreren kjører CLI-en i `migrate`. Compose-blokkene videresender dem fra `.env`; har du egne override-filer, sjekk at de gjør det samme, ellers fryser CLI-en på grunnmålene alene mens senteret ser de utvidede.
7. **Utføreren** (§5): rull ut en versjon som inneholder del b på vanlig måte (utførerens register-kall kjøres i LKG-imaget, så LKG må ha kommandoene `lkg`, `preflight` og `record deploy --gated`), og registrer den så med `baseline`.

Av igjen: fjern flagget (eller sett `off`) og start på nytt. Registeret blir liggende; ruten viser ikke EV-8, og alle skrivende kommandoer nektes. Utføreren nekter da utrulling (`release_plane_off`); `rollback` virker fortsatt (den sier fra om det som ikke kunne registreres).

## 4. Registeret (CLI)

Alle skrivende kommandoer er **tørrkjøring** uten `--confirm <tenant_id>` (nøyaktig den konfigurerte tenant-id-en). `--confirm` er et vern mot tastefeil, **ikke autentisering**: den som kan kjøre skriptet på verten, kan skrive i registeret. Et avslag med `--confirm` skrives i kjeden (`plan` og `advance`). Exit-koder: 0 = ok eller tillatt tørrkjøring, 2 = bruksfeil eller ugyldig flagg (ingenting gjort), 3 = avvist av reglene, flagget eller skjemaet.

```
ops/nas/release.sh status
ops/nas/release.sh lkg [--release <id>]
ops/nas/release.sh preflight --release <id> --stage canary|full [--confirm <tenant_id>]
ops/nas/release.sh plan --sha <40 hex> --class E0|E1|E2 --kind <type> [--confirm <tenant_id>]
ops/nas/release.sh advance --release <id> --to staging|canary|full [--eval evc_<32 hex>] [--review <ref>] [--confirm <tenant_id>]
ops/nas/release.sh record deploy --release <id> --stage staging|canary|full [--confirm <tenant_id>]
ops/nas/release.sh record rollback --release <id> --reason <årsak> [--confirm <tenant_id>]
ops/nas/release.sh record abandon --release <id> [--confirm <tenant_id>]
ops/nas/release.sh record manifest --sha <40 hex> [--release <id>] --health healthy|unhealthy|unknown [--lkg] [--manual-baseline] --manifest-stdin [--confirm <tenant_id>] < manifest.json
```

`lkg` og `preflight` leser bare (utføreren bruker dem). Årsaker for tilbakerulling: `eval_regression`, `error_spike`, `latency_breach`, `cost_spike`, `data_quality_breach`, `security_alarm`, `health_check_failed`, `owner_decision`.

**Commit-id:** registeret tar alltid hele id-en (40 tegn). Finn den med `git rev-parse HEAD` (eller `git rev-parse <gren eller kort id>`) i repoet på verten.

**Manifestet** (kun når du registrerer for hånd; utføreren lager det selv) er JSON med nøyaktig feltene `images`, `config_hash` og `migration_head`:

```json
{ "images": { "api": "sha256:<64 hex>" }, "config_hash": "<64 hex>", "migration_head": "320_finance_payout_cap_reservations.sql" }
```

- `images`: tjeneste -> image-id (`docker image inspect --format '{{.Id}}' <image>`).
- `config_hash`: SHA-256 over konfigurasjonen du faktisk kjører med, uten hemmeligheter (f.eks. `sha256sum infra/local/docker-compose.yml`). Utføreren bruker i stedet en HMAC over det rendrede oppsettet med en vertslokal salt, så et manuelt manifest og utførerens kan ikke sammenlignes på dette feltet.
- `migration_head`: nyeste migrasjonsfil i den utrullede commiten (`ls modules/core/src/db/migrations | sort -V | tail -n 1`).

Bruk `--manifest-stdin` og send filen inn på stdin: `--manifest-file` leses **inne i** `migrate`-containeren, ikke fra verten.

## 5. Utføreren på verten (`ops/release/`)

### 5.1 Forutsetninger

- **Node 22, git og Docker Compose v2 på verten** (ikke i en container: utføreren nekter da med `running_in_container`).
- Kjør den som en bruker som **eier repoet og har docker-tilgang**. Med `sudo` fra eieren godtar git repoet; kjører du som en annen bruker, får du `git_unsafe_directory`. Miljøvariabler forsvinner gjennom `sudo`: bruk da flaggene (`--env-file`, `--state-dir`).
- Arbeidstreet må være **nøyaktig commiten** (ingen endrede eller utrackede filer), og utgivelsens commit må være sjekket ut.
- **Anbefalt:** kjør utføreren fra en egen, gjennomgått utsjekk (f.eks. `main`) og pek på utsjekken med kandidaten: `<verktøy-utsjekk>/ops/release/release-exec.sh deploy --repo <utsjekk med kandidaten> …`. Da kan ikke kandidatens egen kode endre verktøyet som vurderer den.
- Tilstandsmappen (standard `<repo>/../jarvis-release-state`, ellers `JARVIS_RELEASE_STATE_DIR`/`--state-dir`) ligger **utenfor** repoet og må være **den samme hver gang** (journal, lokal LKG-kopi, salt til konfig-hashen, eksporter av commitene, lås). Ingenting der inneholder verdier fra `.env`.
- Bruker du override-filer (f.eks. `infra/backup/docker-compose.backup-status.yml` eller job-runner-overriden), oppgi **alle** med `--compose-file` (også `infra/local/docker-compose.yml`); ellers nektes utrullingen (`compose_files_mismatch`) i stedet for å fjerne overriden stille.
- **Aldri `docker image prune -a` eller `docker system prune -a`:** de sletter LKG-image-ene (og `migrate`-imaget). Utføreren nekter da (`lkg_image_missing`/`register_image_missing`) i stedet for å bygge noe. Vanlig `docker image prune` (kun uten tagg) er trygt. Gamle kandidat-tagger (`localhost/jarvis-release/*:c-…`) ryddes ikke automatisk (`DEFERRED`).

### 5.2 Kommandoer

```
ops/release/release-exec.sh status
ops/release/release-exec.sh baseline [--manual-baseline] [--apply --confirm <tenant_id>]
ops/release/release-exec.sh deploy --release <id> --stage canary|full [--with-migrations] [--apply --confirm <tenant_id>]
ops/release/release-exec.sh rollback [--release <id>] [--reason <årsak>] [--apply --confirm <tenant_id>]
```

Windows (PowerShell): `powershell -File ops\release\release-exec.ps1 <kommando> …`. Felles valg: `--repo`, `--env-file`, `--compose-file` (kan gjentas), `--state-dir`, `--health-timeout` (300 s), `--settle` (30 s), `--poll-ms`. Miljø: `JARVIS_ENV_FILE`, `JARVIS_COMPOSE_FILE`, `JARVIS_RELEASE_STATE_DIR`. **Alt er tørrkjøring uten `--apply --confirm <tenant_id>`.**

Exit-koder: `0` ok · `1` utført (utrulling eller rollback), men **ikke registrert** (utskriften gir kommandoen for hånd) · `2` bruksfeil · `3` avvist (eller intern feil), ingenting byttet · `4` **rollback feilet**, eller intern feil etter at noe kan være byttet (sjekk `status`, rett opp) · `5` utrullingen feilet og er **rullet tilbake**.

### 5.3 Hva `deploy` gjør

**Forhåndssjekk (endrer ingenting, også uten `--apply`):**
1. Ingen uferdig operasjon i journalen; rent arbeidstre; HEAD er utgivelsens commit; register-kallene kjøres i LKG-imaget (aldri i kandidaten).
2. LKG finnes, commiten finnes lokalt, og LKG-image-ene finnes. `deploy` krever også den **lokale** LKG-kopien i tilstandsmappen (`baseline` skriver den): registeret leses aldri med kandidatens compose-filer.
3. Compose-prosjektnavnet og tjenestesettet er uendret (også hvilke tjenester som kjører hele tiden), ingen endring i ikke-bygde tjenester, nettverk, volumer eller andre filer i `infra/local/` enn compose, env-generatoren, profiler, Dockerfiles og seccomp, og i de bygde tjenestene ingen endring i felt som gir rettigheter eller vertstilgang (`volumes`, `privileged`, `cap_*`, `security_opt`, `user`, `ports`, `networks`, `build` m.fl.) og ingen fjernet helsesjekk. Miljø og kommando kan endres. (Ellers: rull ut for hånd og registrer en ny grunnlinje.)
4. Registerets port (trinn autorisert, ikke tilbakerullet, frys, budsjett, flagg).
5. Migrasjoner siden LKG: ingen fjernet eller endret, ingen **brytende** (se §5.5), databasen har ikke noe utgivelsen mangler, og nye (additive) migrasjoner krever `--with-migrations`.
6. Postgres kjører, og tjenestene er laget med de samme compose-filene.

**Med `--apply`:**
7. Bygger kandidaten under **egne** image-navn (kjørende tjenester og tagger røres ikke).
8. Porten registrerer utrullingen **atomisk før noe byttes** (`record deploy --gated`). Avslag = ingenting byttet.
9. Migrerer (kandidatens `migrate`), bytter til kandidatens image-er og starter de langtkjørende tjenestene (`up -d --no-build --no-deps --force-recreate`).
10. Venter til **alle** kjører nøyaktig kandidatens image-er, er friske (der de har helsesjekk; `worker` har ingen) og ikke starter om gjennom `--settle`, innen `--health-timeout`.
11. Registrerer et sunt manifest; `--stage full` gjør det til **last-known-good**.

Feiler noe fra steg 9, rulles det **automatisk** tilbake: LKG-image-id-ene tagges tilbake, tjenestene startes med **LKG-commitens egne compose-filer**, helsesjekkes, og utfallet registreres (`unhealthy` + tilbakerulling med `health_check_failed`; etter Ctrl-C, `kill` eller brutt SSH-økt med `owner_decision`, uten usunt manifest). Går også rollbacken galt: exit 4 med de eksakte kommandoene for hånd, og `rollback --apply` kan kjøres igjen.

Dør utføreren midt i byttet (strømbrudd, `kill -9`), nektes neste utrulling (`unfinished_operation`) til `rollback --apply` har satt LKG tilbake.

### 5.4 Rollback

`rollback` angrer **den siste utrullingen**: en avbrutt fullføres til sin LKG; etter en vellykket utrulling går tjenestene tilbake til forrige LKG, og tilbakerullingen registreres (commiten kan da ikke gå videre). Står tjenestene allerede på LKG og er ikke `unhealthy`, byttes ingenting (en usunn LKG startes på nytt). Er utførerens egne tilstandsfiler ødelagt, nekter `deploy`; `rollback --apply` virker likevel og skriver dem på nytt. Rollback blokkeres aldri av frys eller budsjett, og virker med registeret nede (lokal LKG-kopi; utføreren skriver ut kommandoen for det som må registreres for hånd, og avslutter med `1`). Med utgivelsesflagget **av** settes tjenestene også tilbake, men registeret nekter å skrive tilbakerullingen (`release_plane_off`): slå flagget på og kjør kommandoen utskriften gir. Manuell rollback **nektes** når migrasjoner anvendt etter målet er brytende eller ukjente (`rollback_blocked_breaking_migration`, `applied_migration_unknown`): gammel kode virker ikke mot det skjemaet. Databasen rulles aldri tilbake, og `.env` heller ikke: en advarsel (`config_drift_since_lkg`) sier når oppsettet er endret siden LKG.

### 5.5 Migrasjoner og kontraktfasen

Utføreren ruller kun ut utgivelser der alle nye migrasjoner er **additive** (gammel kode virker videre under og etter byttet). Nektet (`migration_breaking`) er bl.a. `DROP`, `RENAME`, typeendring, `TRUNCATE`, dataendring i eksisterende tabeller, innstramming (`NOT NULL` uten standardverdi, nye begrensninger, unike indekser, `REVOKE`, RLS på eksisterende tabell) og **enhver setningstype skanneren ikke kjenner** (ukjent = brytende).

En brytende endring (kontraktfasen) er en **egen utgivelse** etter at den additive er observert i minst `MIGRATION_CONTRACT_MIN_OBSERVATION_HOURS` (168 timer). **Observasjonsvinduet håndheves ikke av koden** (`migration-gate.ts` har ingen kaller i utgivelsesveien); det er ditt ansvar. Den ruller du ut for hånd (se `NAS_UPDATE_HF1_HF2.md`) og registrerer etterpå med `baseline --manual-baseline` (attestert av deg, ikke gått gjennom trinnene). Etter en slik utgivelse nekter utføreren rollback forbi den.

### 5.6 Vanlig rekkefølge

1. **Grunnlinje** (én gang, og etter hver utrulling du gjør for hånd): `ops/release/release-exec.sh baseline --apply --confirm <t>` på commiten de kjørende image-ene er bygget fra (legg til `--manual-baseline` når en annen commit er sist kjent god).
2. Sjekk ut kandidaten, og `ops/nas/release.sh plan --sha <sha> --class E0 --kind config --confirm <t>` (utgivelsen står i `shadow`).
3. **Eval:** kjør gullstandarden for kandidaten med `request_id` `rel:<sha>` (et nytt forsøk får `rel:<sha>:2`; samme `request_id` gir samme kjøring) og en baseline-kjøring. Svarer en kjøring `status: "partial"`, kjør `continue_run` til den er `completed` **før** du åpner sammenligningen. Døm den blinde sammenligningen **ærlig**: bare `pass` låser opp. En `regression` eller `rejected_security` sperrer commiten også ved nytt forsøk; rett da kandidaten (ny commit). Se `WPEV4_EVAL_LAB.md`.
4. **Staging:** `ops/nas/release.sh advance --release <id> --to staging --eval <evc_…> --review <ref> --confirm <t>`. Sammenligningen og referansen lagres; senere trinn trenger dem ikke på nytt (oppgir du en ANNEN sammenligning senere, avslås trinnet: `eval_mismatch`). Rull ut i staging selv om du har et slikt miljø, og `record deploy --stage staging`.
5. **Canary:** `ops/nas/release.sh advance --release <id> --to canary --confirm <t>`, så `ops/release/release-exec.sh deploy --release <id> --stage canary --apply --confirm <t>` (først uten `--apply` for å se planen).
6. **Full:** `ops/nas/release.sh advance --release <id> --to full --confirm <t>` (er timebudsjettet brukt av canary, vent til neste UTC-time), så `release-exec.sh deploy --release <id> --stage full --apply --confirm <t>`.
7. Ser du noe galt etterpå: `release-exec.sh rollback --apply --confirm <t> --reason <årsak>`.

Uten utføreren kan stegene 5-6 fortsatt gjøres for hånd: rull ut, `record deploy --stage …`, `record manifest … --health healthy [--lkg]`.

## 6. E2 (inntil godkjenningsflyten er koblet)

En E2-utgivelse kan planlegges, men `advance` avslås alltid (`approval_flow_not_wired`), og utføreren ruller derfor aldri ut E2. Skal du rulle ut en E2-endring nå:

1. **Ikke** `plan` den. Rull den ut selv (utenfor registeret) og registrer versjonen som grunnlinje:
   `ops/release/release-exec.sh baseline --manual-baseline --apply --confirm <t>` (eller `record manifest … --lkg --manual-baseline`).
   Den vises som attestert av eier, ikke gått gjennom trinnene.
2. Har du alt planlagt den: `ops/nas/release.sh record abandon --release <id> --confirm <t>` **før** du registrerer noen `canary`- eller `full`-utrulling. En registrert slik utrulling (også en ikke autorisert) stenger forlating; da kan commiten ikke bli grunnlinje mens utgivelsen står åpen, og en tilbakerulling merker den som dårlig.

## 7. Tilbakerulling for hånd (uten utføreren)

Registeret ruller ikke tilbake noe selv.

1. **Registrer først at versjonen er dårlig**, ellers kan `status` vise nettopp den som sist kjent god (etter `full`):
   `ops/nas/release.sh record rollback --release <id> --reason <årsak> --confirm <t>`
   Har commiten ingen utgivelse (en grunnlinje), registrer i stedet en dom som ikke er sunn:
   `ops/nas/release.sh record manifest --sha <dårlig sha> --health unhealthy --manifest-stdin --confirm <t> < manifest.json`
2. `ops/nas/release.sh status` viser last-known-good (hele commit-id-en, registreringstidspunkt og image-id pr. tjeneste).
3. Rull tilbake slik en utrulling faktisk gjøres (se `NAS_UPDATE_HF1_HF2.md`): `git checkout <lkg sha>` og `sudo docker compose --env-file .env -f infra/local/docker-compose.yml up -d --build` (med de samme override-filene du ellers bruker). Databasemigrasjoner rulles **ikke** tilbake: sammenlign `migration_head` i manifestet med det basen har kjørt før du bytter versjon. Et nytt bygg gir ikke nødvendigvis de samme image-id-ene. Gå tilbake til grenen med `git switch main` når du er ferdig.
4. Registrer dommen for commiten du nå kjører: `ops/nas/release.sh record manifest --sha <lkg sha> --health healthy --manifest-stdin --confirm <t> < manifest.json`.

**Ren konfigfeil** (commiten er god, bare konfigurasjonen var feil): ikke sjekk ut en eldre commit. Gjenopprett forrige konfigurasjon på **samme commit**, start på nytt og registrer dommen for den commiten (som i steg 4, men med samme sha og uten `--lkg`). Har du registrert en tilbakerulling (steg 1), gjelder den hele commiten: den blir først sist kjent god igjen gjennom en **ny utgivelse** til `full` (en grunnlinje med `--lkg` avslås med `lkg_sha_rolled_back`, også med `--manual-baseline`), og til da viser `status` en eldre commit (eller ingen). Registrerte du bare en usunn dom (ingen tilbakerulling), og commiten har ingen åpen utgivelse, kan den settes som grunnlinje igjen med `--lkg`; da kreves `--manual-baseline` hvis en annen commit er sist kjent god.

## 8. Kjente begrensninger

**Utføreren:**
- Utføreren er kode i repoet: kjører du den fra kandidatens utsjekk, kjører du kandidatens versjon av verktøyet (se §5.1).
- Kandidatens compose-fil kan endre rettigheter for de bygde tjenestene (som ved en manuell utrulling). `check:containment` vokter den innsjekkede fila; se over compose-endringen før `--apply`.
- Helse = containerens helsesjekk, omstarter og image-id. Ingen prøve av selve funksjonen (innlogging, samtale): se etter selv.
- Tidsavbrudd i migreringen (30 min) stopper `docker compose run`, men engangscontaineren kan fortsette (`NOT VERIFIED`): sjekk `docker ps`. Migrasjonene er additive, så LKG virker uansett.
- Svarer ikke registeret på det atomiske utrullingskallet, byttes ingenting; registeret kan likevel ha en utrullingsrad som aldri skjedde (den bruker en budsjettplass; ikke gjør noe med den).
- `rollback` feiler registreringen, eller rollbacken selv feiler: les utskriften, den gir de manuelle kommandoene.

**Registeret:**
- Utrullinger du gjør uten å registrere dem, telles ikke i budsjettet. Registeret kan ikke vite om dem.
- Klassen og typen oppgis av deg; registeret kontrollerer bare gulvet. `--with-migrations` er din attestasjon; utføreren hever ikke klassen til E2 selv om utgivelsen har migrasjoner.
- Helsedommen ved manuell registrering, utrullingene og review-referansen er attestert av deg.
- Eval-laben kjører en **modell** gjennom ModelGateway i den installasjonen som kjører nå, ikke kandidatcommitens kode. Bindingen `rel:<sha>` i `request_id` er din attestasjon av at kjøringene gjelder denne utgivelsen. En endring i prompt, personlighet eller ruting måles derfor bare så langt kjøringene du starter faktisk bruker den (kandidat-evaluering uten sideeffekter hører til del c).
- LKG må være en **annen commit** enn kandidaten. En ren konfigendring uten ny commit kan derfor bare gå gjennom registeret (som en ny utgivelse av samme commit) når det også finnes en sist kjent god for en annen commit, typisk en eldre; ellers avslås trinnet med `last_known_good_missing`.
- `record deploy` for en ikke autorisert `canary`- eller `full`-utrulling varsler bare i tørrkjøringen om at forlating dermed stenges; kommandoen med `--confirm` gjentar ikke varselet (`DEFERRED`).
- Tørrkjøringen av `record rollback` sier at utgivelsen stoppes, men tilbakerullingen gjelder hele commiten. `status` og senteret viser en annen utgivelse av samme commit som vanlig selv om den er stoppet, og senterets rad for sist kjent god kan stå som i orden selv om kjede-raden er `FAIL` (`DEFERRED`).
- En for høy `--class` ved `plan --confirm` (også en skrivefeil) hever klassegulvet for commiten permanent, også om utgivelsen forlates (`DEFERRED`).
- En fjernet hale av hendelseskjeden (de siste hendelsene slettet av en administrator med triggerne avslått) oppdages ikke av kjeden alene.
- Kjeden dekker hendelsene og manifestene, ikke utgivelsesraden: en administrator med triggerne avslått kan endre trinnet eller bundet evidens på en rad uten at kjeden merker det.
- Senteret kan ikke leses mens kill switch er på (ruten er selv et verktøykall gjennom Policy Gateway); `status` i CLI-en viser frysen.
- CLI-en leser tjenestemålene på nytt ved hver kjøring; api-et mellomlagrer rapporten i 30 sekunder, så senteret kan i et kort vindu vise en eldre avgjørelse.

## 9. NOT VERIFIED

- Utføreren mot ekte Docker (testet mot en falsk `docker` og ekte git-repo og filer), og en ekte utrulling og rollback på eierens PC/NAS (D-550).
- `release-exec.ps1` og utføreren på Windows.
- `ops/nas/release.sh` mot ekte Docker (testet mot en falsk `docker` på PATH).
- Ekte konstitusjonssignatur (kun testnøkler); ekte SLO-kilder i drift.
- At flaggene for de utvidede tjenestemålene når `migrate` på en ekte installasjon (kun compose-genereringen og profilvaktene er testet).
