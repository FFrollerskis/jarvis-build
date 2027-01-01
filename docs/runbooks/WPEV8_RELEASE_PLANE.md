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
| Signert E2-godkjenning av en utgivelse | `DEFERRED` (`approval_flow_not_wired`): E2 kan planlegges, men aldri gå videre |
| Utfører (automatisk utrulling og tilbakerulling), automatisk merge, trafikkdeling, tenant-canary, off-site kopi av images, sky-utrulling | `DEFERRED` (del b og senere) |
| Selvreparasjon (EV9) og recovery controller (EV20) | Ikke i denne pakken |

## 2. Reglene som håndheves

- **Trinn:** `shadow -> staging -> canary -> full`, aldri hopp (håndheves i koden og av en databasetrigger).
- **Klasse:** E0-E2 i registeret; E3 avvises. Klassen kan aldri ligge under typens gulv: `prompt`, `personality`, `routing` minst E1; `schema`, `dependency`, `credential`, `network`, `protected-adjacent` minst E2; `config` og `code` kan være E0.
- **E2 går aldri videre:** det finnes ingen trygg vei til å lage et signert godkjenningsobjekt for en utgivelse. `--confirm` godkjenner aldri E2.
- **Review:** alt over E0 krever en referanse til en uavhengig review (`--review pr-170`). Den er **attestert av deg**, ikke verifisert av registeret.
- **Eval-bevis:** en eval-lab-sammenligning (`evc_…`) som er bedømt `pass`, der begge kjøringer er `completed`, og der kandidatkjøringens `request_id` er `rel:<40-tegns sha>` eller `rel:<sha>:<noe>`. Samme sammenligning kan ikke brukes av to utgivelser.
- **Last-known-good:** det må finnes en annen commit enn kandidaten med en sunn LKG-dom, uten senere dom som ikke er sunn og uten senere tilbakerulling. Uten LKG går ingen utgivelse videre.
- **Endringsfrys (ukjent = frys):** åpen hendelse, manglende observerbarhet (minst ett tjenestemål må være målt), SLO-brudd, kill switch, eller noen av disse uleselige. I tillegg en uverifisert konstitusjon.
- **Budsjett:** grensene kommer kun fra den **verifiserte** konstitusjonen (utrullinger pr. hel UTC-time og pr. UTC-døgn, samt auto-merge E1 pr. døgn). `canary` og `full` bruker én plass hver pr. utgivelse; en registrert, ikke autorisert utrulling bruker også en plass. Porten vurderer budsjettet ved **alle** trinnskifter: er det brukt opp, står også `shadow -> staging` stille.
- **Canary:** for `prompt`, `personality`, `routing` og alt over E0 kreves en autorisert canary-utrulling **og** en sunn dom for utgivelsen registrert etter den, før `full`.
- **Helse:** en dom som ikke er `healthy` for commiten stopper trinnskiftet, også om den ble registrert uten `--release` eller før utgivelsen ble planlagt. Den oppheves bare av en senere sunn dom **på utgivelsen**.
- **Tilbakerulling:** en tilbakerullet utgivelse går aldri videre, og commiten kan bare bli LKG igjen gjennom en ny utgivelse som når `full`.
- **Grunnlinje:** et manifest uten `--release` kan merkes LKG bare for en commit uten åpen eller tilbakerullet utgivelse.
- **Kjeden:** endrede eller fjernede hendelser og manifester oppdages, og da går ingen trinnskifter før du har sett på det.

## 3. Aktivering (eieren)

1. Kjør migrasjonene (288 følger med i det vanlige migreringssteget).
2. Signer konstitusjonen: følg `EV0_CONSTITUTION_SIGNING.md` (manifestet, `constitution.v1.sig` og `constitution.pub.pem` i repoet via en eier-PR), fest `JARVIS_CONSTITUTION_PUBKEY_SHA256` og `JARVIS_CONSTITUTION_MIN_VERSION` i `.env`, og bygg api-imaget på nytt (`config/` kopieres inn i imaget). Uten dette kan alt leses, men **hvert** trinnskifte nektes (`freeze:constitution_unverified`).
3. Sett `JARVIS_EV_RELEASE_PLANE=on` i `.env` og start api på nytt. Kun `on` er på; usatt eller tom er av; alt annet (også `off`) stopper api-oppstarten (`release_plane_flag_invalid_refusing_to_start`) og gir exit 2 i CLI-en.
4. Vil du se EV-8-delen i senteret, må også `JARVIS_CONTROL_CENTER_EVOLUTION=on` være satt.
5. Eval-laben må være i bruk (`JARVIS_EV_EVAL_RUNS=on`, se `WPEV4_EVAL_LAB.md`), og gullstandarden må ha **minst 20 oppgaver** som begge kjøringene faktisk får svar på. Færre gir alltid dommen `insufficient_data`, og ingen utgivelse går videre (`eval_not_passed`).

Av igjen: fjern flagget og start på nytt. Registeret blir liggende; ruten viser ikke EV-8, og alle skrivende kommandoer nektes.

## 4. Bruk

Alle skrivende kommandoer er **tørrkjøring** uten `--confirm <tenant_id>` (nøyaktig den konfigurerte tenant-id-en). Et avslag med `--confirm` skrives i kjeden (`plan` og `advance`). Exit-koder: 0 = ok eller tillatt tørrkjøring, 2 = bruksfeil eller ugyldig flagg (ingenting gjort), 3 = avvist av reglene, flagget eller skjemaet.

```
ops/nas/release.sh status
ops/nas/release.sh plan --sha <40 hex> --class E0|E1|E2 --kind <type> [--confirm <tenant_id>]
ops/nas/release.sh advance --release <id> [--eval evc_<32 hex>] [--review <ref>] [--confirm <tenant_id>]
ops/nas/release.sh record deploy --release <id> --stage staging|canary|full [--confirm <tenant_id>]
ops/nas/release.sh record rollback --release <id> --reason <årsak> [--confirm <tenant_id>]
ops/nas/release.sh record manifest --sha <40 hex> [--release <id>] --health healthy|unhealthy|unknown [--lkg] --manifest-stdin [--confirm <tenant_id>] < manifest.json
```

Årsaker for tilbakerulling: `eval_regression`, `error_spike`, `latency_breach`, `cost_spike`, `data_quality_breach`, `security_alarm`, `health_check_failed`, `owner_decision`.

Manifestet er JSON med nøyaktig feltene `images`, `config_hash` og `migration_head`:

```json
{ "images": { "api": "sha256:<64 hex>" }, "config_hash": "<64 hex>", "migration_head": "288_release_plane.sql" }
```

- `images`: tjeneste -> image-id (`docker image inspect --format '{{.Id}}' <image>`).
- `config_hash`: SHA-256 over konfigurasjonen du faktisk kjører med, uten hemmeligheter (f.eks. `sha256sum infra/local/docker-compose.yml`).
- `migration_head`: nyeste migrasjonsfil i den utrullede commiten.

Vanlig rekkefølge:

1. **Grunnlinje** (én gang, før første utgivelse): registrer versjonen som kjører nå: `record manifest --sha <kjørende sha> --health healthy --lkg --manifest-stdin --confirm <tenant_id> < manifest.json`.
2. `plan` for kandidaten (utgivelsen står i `shadow`).
3. Kjør gullstandarden for kandidaten med `request_id` `rel:<sha>` (ved nytt forsøk `rel:<sha>:2`; samme `request_id` gir samme kjøring) og en baseline-kjøring, og døm den blinde sammenligningen slik at den blir `pass` (se `WPEV4_EVAL_LAB.md`).
4. `advance --release <id> --eval <evc_…> --review <ref>` -> `staging`. Sammenligningen og referansen lagres; senere trinn trenger dem ikke på nytt.
5. Rull ut i staging selv, og `record deploy --release <id> --stage staging`.
6. `advance` -> `canary`. Rull ut canary selv, `record deploy --stage canary`, og `record manifest --release <id> --health healthy`.
7. `advance` -> `full`. Rull ut, `record deploy --stage full`, og `record manifest --release <id> --health healthy --lkg`.

## 5. Tilbakerulling (manuelt)

Registeret ruller ikke tilbake noe.

1. `status` viser last-known-good (commit, registreringstidspunkt og image-id pr. tjeneste).
2. Rull tilbake til disse image-id-ene med den vanlige utrullingsprosedyren (se `NAS_UPDATE_HF1_HF2.md`). Databasemigrasjoner rulles ikke tilbake automatisk: sjekk `migration_head` mot den nåværende basen før du bytter image.
3. `record rollback --release <id> --reason <årsak> --confirm <tenant_id>`: utgivelsen kan ikke gå videre.
4. Registrer dommen for commiten du nå kjører: `record manifest --sha <lkg sha> --health healthy --manifest-stdin --confirm <tenant_id> < manifest.json`.

## 6. Kjente begrensninger

- Utrullinger du gjør uten å registrere dem, telles ikke i budsjettet. Registeret kan ikke vite om dem.
- Klassen og typen oppgis av deg; registeret kontrollerer bare gulvet.
- Helsedommen og review-referansen er attestert av deg.
- Eval-laben kjører en **modell** gjennom ModelGateway i den installasjonen som kjører nå, ikke kandidatcommitens kode. Bindingen `rel:<sha>` i `request_id` er din attestasjon av at kjøringene gjelder denne utgivelsen. En endring i prompt, personlighet eller ruting måles derfor bare så langt kjøringene du starter faktisk bruker den (kandidat-evaluering uten sideeffekter hører til del c).
- LKG må være en **annen commit** enn kandidaten. En ren konfigendring uten ny commit kan derfor ikke gå gjennom registeret.
- En fjernet hale av hendelseskjeden (de siste hendelsene slettet av en administrator med triggerne avslått) oppdages ikke av kjeden alene.
- Endring av migrasjonsskjema under en utrulling er ikke en del av registeret.

## 7. NOT VERIFIED

- Ekte utrulling og tilbakerulling på eierens PC/NAS (D-550).
- `ops/nas/release.sh` mot ekte Docker (testet mot en falsk `docker` på PATH).
- Ekte konstitusjonssignatur (kun testnøkler); ekte SLO-kilder i drift.
