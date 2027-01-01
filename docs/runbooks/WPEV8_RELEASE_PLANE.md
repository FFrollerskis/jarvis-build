# WP-EV8 del a: utgivelsesregister og trinnmaskin

**Status:** bygget og koblet til eierens CLI og til lesebildet i Evolusjon-senteret, bak `JARVIS_EV_RELEASE_PLANE` (**AV som standard** og da identisk med før). Registeret **utfører ingenting**: ingen utrulling, ingen merge, ingen tilbakerulling (selvendring er frosset, D-397). `NOT VERIFIED` mot en ekte utrulling og på eierens PC/NAS (D-550).

Registeret holder rede på utgivelsen av en commit gjennom trinnene `shadow -> staging -> canary -> full`: reglene for neste trinn, budsjettet for utrullinger, manifestene (image-id-er, konfig-hash, migrasjonshode), hvilken versjon som er **sist kjent god** (LKG), og en append-only, hash-kjedet logg.

## 1. Hva er koblet, og hva er ikke

| Del | Status |
|---|---|
| Lager: migrasjon 288 (`release_runs`, `release_events`, `release_manifests`), klasse GLOBAL; runtime-rollen har bare `SELECT`, kun admin skriver; append-only, hash-kjede og trinnmaskin håndheves også av databasen | `WIRED` |
| Regler: `release-register.ts` (rene regler), `release-store.ts` (lesing), `release-writer.ts` (skriving) og `release-gate.ts` (`decideRelease`, eneste regelmotor), i den E3-beskyttede mappen `modules/self-modification/src/evolution/` | `WIRED` gjennom CLI-en |
| Felles endringsfrys `packages/contracts/src/change-freeze.ts`, brukt av porten og av verdikretsløpet | `WIRED` |
| Eier-CLI `apps/api/src/release-{cli,main}.ts` og `ops/nas/release.sh` (den eneste skriveveien; `check:containment` holder den ute av api- og worker-prosessen) | `WIRED` |
| EV-8-delen i Evolusjon-senteret (kun lesing: siste utgivelser, trinn, brukt budsjett, LKG, frys) | `WIRED` med flagget og `JARVIS_CONTROL_CENTER_EVOLUTION=on` |
| Signert E2-godkjenning av en utgivelse | `DEFERRED` (`approval_flow_not_wired`): E2 kan planlegges, men aldri gå videre (§5) |
| Utfører (automatisk utrulling og tilbakerulling), automatisk merge, trafikkdeling, tenant-canary, off-site kopi av images, sky-utrulling | `DEFERRED` (del b og senere) |
| Automatisk gjenoppretting av en ødelagt kjede, krav om nyeste suiteversjon og eget sikkerhetsgulv i eval-beviset | `DEFERRED` |
| Selvreparasjon (EV9) og recovery controller (EV20) | Ikke i denne pakken |

`staging` og `canary` er trinn i registeret, ikke egne miljøer: hva du faktisk kjører i dem, bestemmer du selv (registeret har ingen egen infrastruktur for dem).

## 2. Reglene som håndheves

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
- **Utrulling på en utgivelse som er tilbakerullet eller forlatt** registreres, men er **ikke autorisert** og teller ikke som canary-evidens (en `canary`- eller `full`-utrulling bruker fortsatt en budsjettplass).
- **Kjeden:** endrede eller fjernede hendelser og manifester oppdages, og da går ingen trinnskifter. Det finnes ingen automatisk gjenoppretting: finn årsaken (hvem har hatt admin-tilgang til basen?) og ikke rediger radene for hånd. Gjenoppretting fra backup er en egen, manuell avgjørelse (`DEFERRED`).
- **Sporbarhet:** hver hendelse bærer person-id (aktør), tenant-id og en økt-id (`cli-release-…`). Registeret er globalt og append-only; disse id-ene fjernes ikke av sletting.

## 3. Aktivering (eieren)

1. Kjør migrasjonene (288 følger med i det vanlige migreringssteget).
2. Signer konstitusjonen: følg `EV0_CONSTITUTION_SIGNING.md` (manifestet, `constitution.v1.sig` og `constitution.pub.pem` i repoet via en eier-PR), fest `JARVIS_CONSTITUTION_PUBKEY_SHA256` og `JARVIS_CONSTITUTION_MIN_VERSION` i `.env`, og bygg api-imaget på nytt (`config/` kopieres inn i imaget). Uten dette kan alt leses, men **hvert** trinnskifte nektes (`freeze:constitution_unverified`).
3. Sett `JARVIS_EV_RELEASE_PLANE=on` i `.env` og start api på nytt. `on` er på; usatt, tom eller `off` er av; alt annet stopper api-oppstarten (`release_plane_flag_invalid_refusing_to_start`) og gir exit 2 i CLI-en.
4. Vil du se EV-8-delen i senteret, må også `JARVIS_CONTROL_CENTER_EVOLUTION=on` være satt.
5. Eval-laben må være i bruk (`JARVIS_EV_EVAL_RUNS=on`, se `WPEV4_EVAL_LAB.md`), og gullstandarden må ha **minst 20 oppgaver** som begge kjøringene faktisk får svar på. Færre gir alltid dommen `insufficient_data`, og ingen utgivelse går videre (`eval_not_passed`).
6. Bruker du de utvidede tjenestemålene: `JARVIS_EV_SLO_EXTENDED` (og `JARVIS_WORKER_REGISTRY`/`JARVIS_EV_OUTCOME_LEDGER` om de er på) må nå **både** `api` og `migrate`, for `ops/nas/release.sh` kjører CLI-en i `migrate`. Compose-blokkene videresender dem fra `.env`; har du egne override-filer, sjekk at de gjør det samme, ellers fryser CLI-en på grunnmålene alene mens senteret ser de utvidede.

Av igjen: fjern flagget (eller sett `off`) og start på nytt. Registeret blir liggende; ruten viser ikke EV-8, og alle skrivende kommandoer nektes.

## 4. Bruk

Alle skrivende kommandoer er **tørrkjøring** uten `--confirm <tenant_id>` (nøyaktig den konfigurerte tenant-id-en). `--confirm` er et vern mot tastefeil, **ikke autentisering**: den som kan kjøre skriptet på verten, kan skrive i registeret. Et avslag med `--confirm` skrives i kjeden (`plan` og `advance`). Exit-koder: 0 = ok eller tillatt tørrkjøring, 2 = bruksfeil eller ugyldig flagg (ingenting gjort), 3 = avvist av reglene, flagget eller skjemaet.

```
ops/nas/release.sh status
ops/nas/release.sh plan --sha <40 hex> --class E0|E1|E2 --kind <type> [--confirm <tenant_id>]
ops/nas/release.sh advance --release <id> --to staging|canary|full [--eval evc_<32 hex>] [--review <ref>] [--confirm <tenant_id>]
ops/nas/release.sh record deploy --release <id> --stage staging|canary|full [--confirm <tenant_id>]
ops/nas/release.sh record rollback --release <id> --reason <årsak> [--confirm <tenant_id>]
ops/nas/release.sh record abandon --release <id> [--confirm <tenant_id>]
ops/nas/release.sh record manifest --sha <40 hex> [--release <id>] --health healthy|unhealthy|unknown [--lkg] [--manual-baseline] --manifest-stdin [--confirm <tenant_id>] < manifest.json
```

Årsaker for tilbakerulling: `eval_regression`, `error_spike`, `latency_breach`, `cost_spike`, `data_quality_breach`, `security_alarm`, `health_check_failed`, `owner_decision`.

**Commit-id:** registeret tar alltid hele id-en (40 tegn). Finn den med `git rev-parse HEAD` (eller `git rev-parse <gren eller kort id>`) i repoet på verten.

**Manifestet** er JSON med nøyaktig feltene `images`, `config_hash` og `migration_head`:

```json
{ "images": { "api": "sha256:<64 hex>" }, "config_hash": "<64 hex>", "migration_head": "320_finance_payout_cap_reservations.sql" }
```

- `images`: tjeneste -> image-id (`docker image inspect --format '{{.Id}}' <image>`).
- `config_hash`: SHA-256 over konfigurasjonen du faktisk kjører med, uten hemmeligheter (f.eks. `sha256sum infra/local/docker-compose.yml`).
- `migration_head`: nyeste migrasjonsfil i den utrullede commiten (`ls modules/core/src/db/migrations | sort -V | tail -n 1`).

Bruk `--manifest-stdin` og send filen inn på stdin: `--manifest-file` leses **inne i** `migrate`-containeren, ikke fra verten.

### Vanlig rekkefølge

`<sha>` er kandidatens hele commit-id, `<t>` tenant-id-en, `<id>` utgivelses-id-en fra steg 2. Kjør hvert steg uten `--confirm` først hvis du vil se hva det gjør.

1. **Grunnlinje** (én gang, før første utgivelse): versjonen som kjører nå:
   `ops/nas/release.sh record manifest --sha <kjørende sha> --health healthy --lkg --manifest-stdin --confirm <t> < manifest.json`
2. **Plan:** `ops/nas/release.sh plan --sha <sha> --class E0 --kind config --confirm <t>` (utgivelsen står i `shadow`).
3. **Eval:** kjør gullstandarden for kandidaten med `request_id` `rel:<sha>` (et nytt forsøk får `rel:<sha>:2`; samme `request_id` gir samme kjøring) og en baseline-kjøring. Svarer en kjøring `status: "partial"`, kjør `continue_run` til den er `completed` **før** du åpner sammenligningen. Døm den blinde sammenligningen **ærlig**: bare `pass` låser opp. En `regression` eller `rejected_security` sperrer commiten også ved nytt forsøk; rett da kandidaten (ny commit). Se `WPEV4_EVAL_LAB.md`.
4. **Til staging:** `ops/nas/release.sh advance --release <id> --to staging --eval <evc_…> --review <ref> --confirm <t>`. Sammenligningen og referansen lagres; senere trinn trenger dem ikke på nytt (oppgir du en ANNEN sammenligning senere, avslås trinnet: `eval_mismatch`).
5. Rull ut i staging selv, og `ops/nas/release.sh record deploy --release <id> --stage staging --confirm <t>`.
6. **Canary:** `ops/nas/release.sh advance --release <id> --to canary --confirm <t>`. Rull ut canary selv, og registrer begge:
   `ops/nas/release.sh record deploy --release <id> --stage canary --confirm <t>`
   `ops/nas/release.sh record manifest --sha <sha> --release <id> --health healthy --manifest-stdin --confirm <t> < manifest.json`
7. **Full:** `ops/nas/release.sh advance --release <id> --to full --confirm <t>` (er timebudsjettet brukt av canary, vent til neste UTC-time). Rull ut, og registrer:
   `ops/nas/release.sh record deploy --release <id> --stage full --confirm <t>`
   `ops/nas/release.sh record manifest --sha <sha> --release <id> --health healthy --lkg --manifest-stdin --confirm <t> < manifest.json`

## 5. E2 (inntil godkjenningsflyten er koblet)

En E2-utgivelse kan planlegges, men `advance` avslås alltid (`approval_flow_not_wired`). Skal du rulle ut en E2-endring nå:

1. **Ikke** `plan` den. Rull den ut selv (utenfor registeret) og registrer versjonen som grunnlinje:
   `ops/nas/release.sh record manifest --sha <sha> --health healthy --lkg --manual-baseline --manifest-stdin --confirm <t> < manifest.json`
   Den vises som attestert av eier, ikke gått gjennom trinnene.
2. Har du alt planlagt den: `ops/nas/release.sh record abandon --release <id> --confirm <t>` **før** du registrerer noen `canary`- eller `full`-utrulling. En registrert slik utrulling (også en ikke autorisert) stenger forlating; da kan commiten ikke bli grunnlinje mens utgivelsen står åpen, og en tilbakerulling merker den som dårlig.

## 6. Tilbakerulling (manuelt)

Registeret ruller ikke tilbake noe.

1. **Registrer først at versjonen er dårlig**, ellers kan `status` vise nettopp den som sist kjent god (etter `full`):
   `ops/nas/release.sh record rollback --release <id> --reason <årsak> --confirm <t>`
   Har commiten ingen utgivelse (en grunnlinje), registrer i stedet en dom som ikke er sunn:
   `ops/nas/release.sh record manifest --sha <dårlig sha> --health unhealthy --manifest-stdin --confirm <t> < manifest.json`
2. `ops/nas/release.sh status` viser last-known-good (hele commit-id-en, registreringstidspunkt og image-id pr. tjeneste).
3. Rull tilbake slik en utrulling faktisk gjøres (se `NAS_UPDATE_HF1_HF2.md`): `git checkout <lkg sha>` og `sudo docker compose --env-file .env -f infra/local/docker-compose.yml up -d --build` (med de samme override-filene du ellers bruker). Databasemigrasjoner rulles **ikke** tilbake: sammenlign `migration_head` i manifestet med det basen har kjørt før du bytter versjon. Et nytt bygg gir ikke nødvendigvis de samme image-id-ene. Gå tilbake til grenen med `git switch main` når du er ferdig.
4. Registrer dommen for commiten du nå kjører: `ops/nas/release.sh record manifest --sha <lkg sha> --health healthy --manifest-stdin --confirm <t> < manifest.json`.

**Ren konfigfeil** (commiten er god, bare konfigurasjonen var feil): ikke sjekk ut en eldre commit. Gjenopprett forrige konfigurasjon på **samme commit**, start på nytt og registrer dommen for den commiten (som i steg 4, men med samme sha og uten `--lkg`). Har du registrert en tilbakerulling (steg 1), gjelder den hele commiten: den blir først sist kjent god igjen gjennom en **ny utgivelse** til `full` (en grunnlinje med `--lkg` avslås med `lkg_sha_rolled_back`, også med `--manual-baseline`), og til da viser `status` en eldre commit (eller ingen). Registrerte du bare en usunn dom (ingen tilbakerulling), og commiten har ingen åpen utgivelse, kan den settes som grunnlinje igjen med `--lkg`; da kreves `--manual-baseline` hvis en annen commit er sist kjent god.

## 7. Kjente begrensninger

- Utrullinger du gjør uten å registrere dem, telles ikke i budsjettet. Registeret kan ikke vite om dem.
- Klassen og typen oppgis av deg; registeret kontrollerer bare gulvet.
- Helsedommen, utrullingene og review-referansen er attestert av deg.
- Eval-laben kjører en **modell** gjennom ModelGateway i den installasjonen som kjører nå, ikke kandidatcommitens kode. Bindingen `rel:<sha>` i `request_id` er din attestasjon av at kjøringene gjelder denne utgivelsen. En endring i prompt, personlighet eller ruting måles derfor bare så langt kjøringene du starter faktisk bruker den (kandidat-evaluering uten sideeffekter hører til del c).
- LKG må være en **annen commit** enn kandidaten. En ren konfigendring uten ny commit kan derfor bare gå gjennom registeret (som en ny utgivelse av samme commit) når det også finnes en sist kjent god for en annen commit, typisk en eldre; ellers avslås trinnet med `last_known_good_missing`.
- `record deploy` for en ikke autorisert `canary`- eller `full`-utrulling varsler bare i tørrkjøringen om at forlating dermed stenges; kommandoen med `--confirm` gjentar ikke varselet (`DEFERRED`).
- Tørrkjøringen av `record rollback` sier at utgivelsen stoppes, men tilbakerullingen gjelder hele commiten. `status` og senteret viser en annen utgivelse av samme commit som vanlig selv om den er stoppet, og senterets rad for sist kjent god kan stå som i orden selv om kjede-raden er `FAIL` (`DEFERRED`).
- En for høy `--class` ved `plan --confirm` (også en skrivefeil) hever klassegulvet for commiten permanent, også om utgivelsen forlates (`DEFERRED`).
- En fjernet hale av hendelseskjeden (de siste hendelsene slettet av en administrator med triggerne avslått) oppdages ikke av kjeden alene.
- Kjeden dekker hendelsene og manifestene, ikke utgivelsesraden: en administrator med triggerne avslått kan endre trinnet eller bundet evidens på en rad uten at kjeden merker det.
- Endring av migrasjonsskjema under en utrulling er ikke en del av registeret.
- Senteret kan ikke leses mens kill switch er på (ruten er selv et verktøykall gjennom Policy Gateway); `status` i CLI-en viser frysen.
- CLI-en leser tjenestemålene på nytt ved hver kjøring; api-et mellomlagrer rapporten i 30 sekunder, så senteret kan i et kort vindu vise en eldre avgjørelse.

## 8. NOT VERIFIED

- Ekte utrulling og tilbakerulling på eierens PC/NAS (D-550).
- `ops/nas/release.sh` mot ekte Docker (testet mot en falsk `docker` på PATH).
- Ekte konstitusjonssignatur (kun testnøkler); ekte SLO-kilder i drift.
- At flaggene for de utvidede tjenestemålene når `migrate` på en ekte installasjon (kun compose-genereringen og profilvaktene er testet).
