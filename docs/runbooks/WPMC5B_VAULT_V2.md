# WP-MC5b: per-org hvelv (`secret_ref`-register, resolver, miljøvakt, job-scopet identitet, rotasjon mot EV-17, sanitert eksport) (HF3 MC-5 del b)

**Status (2026-12-10): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES OG EN LOKAL FAKE INFISICAL-SERVER - IKKE KJØRT MOT NAS-en OG IKKE MOT EN EKTE INFISICAL-INSTANS. INGENTING ER `VERIFIED`. DORMANT: bryteren `JARVIS_MC_VAULT_V2` er AV.**
Branch `claude/wp-mc5b-vault-v2` (base `main` = `e9136e67`). Beslutninger føres av lead/arkitekt (forslag i §16); denne grenen rører ikke `DECISIONS_AND_ASSUMPTIONS.md`, `OPEN_QUESTIONS.md`, `FINDINGS_LEDGER.md` eller andre delte dokumenter.
`CORE_DEPENDENCY_DECISION_REQUIRED=false` (D-64-porten er kjørt: Infisical er allerede valgt som hvelv, D-35, og er ikke kjernen: registeret, policyen, scope-modellen, revisjonen og rotasjonsmodellen er Jarvis-eide (`JARVIS_CANONICAL`); leverandøren lagrer kun verdien (`HYBRID_WITH_CLEAR_AUTHORITY`) bak portene `OrgVaultReader` og `MachineIdentityProvider`; ingen ny leverandør, ingen SDK). **Migrasjon: 174. Flagg: `JARVIS_MC_VAULT_V2` (`off`/`observe`/`enforce`; AV).**
Statusord: LUKKET HER / PARTIAL / DEFERRED / NOT VERIFIED / BLOCKED_EXTERNAL / `unverified` (leverandørfakta jeg ikke har fått bekreftet).
**Fiksrunde 1 (2026-12-10, etter dobbel review):** tidsvakter og tolerant lesing (A-M1, §2), eksport uten medlemskapets epoke og startkoder uten `_v2_` (A-M2, §4/§8), jobbklassen som AMBIENT scope (B-M1, §3), eksplisitt `INFISICAL_ENV` i `enforce` (B-M2, §4/§10/§13) og de lave funnene (identitetsbuffer, `inspect`, tidsgrenser, CLI-vakter, strukturvakten, `ENABLE ALWAYS`). Fortsatt DORMANT og ikke kjørt mot NAS-en eller en ekte Infisical.
**Fiksrunde 2 (2026-12-10, etter delta-reviewen):** CLI-en sier fra om rader som ikke lar seg tolke og nødbremsen gir exit 3 (N-L1, §2 og §9), `migrate`-tjenesten får `INFISICAL_ENV` (N-L2, §9), restore-forbeholdet for `ENABLE ALWAYS` (N-L3, §2 og §11) og en ærlig setning om at jobbklassen ikke er en tillitsgrense (N-L4, §3 og §15). Ingen endring i resolveren, skjemaet eller flaggene.

## 1. Oversikt

| Krav | Status | Hvor | Test |
|---|---|---|---|
| K1 D-41/D-64-port og kapabilitetsmatrise | LUKKET HER; leverandørfakta `unverified` / NOT VERIFIED (§12) | `modules/tool-gateway/src/infisical-org-vault.ts` (`INFISICAL_ORG_VAULT_CAPABILITIES`) | `wpmc5b-runbook.test.ts` (paritet) |
| K2 skjema (`secret_refs`, `secret_ref_events`) og register-CLI | LUKKET HER | `modules/core/src/db/migrations/174_secret_refs.sql`, `modules/core/src/vault-v2/{store,registry,id}.ts`, `apps/api/src/vault-refs-{cli,main}.ts`, `ops/nas/vault-refs.sh` | `wpmc5b-schema.test.ts` (71), `wpmc5b-registry.test.ts` (33), `wpmc5b-vault-refs-cli.test.ts` (70), `wpmc5b-vault-refs.test.mjs` (8) |
| K3 kontrakter og resolver (regler a-g) | LUKKET HER (observe og enforce); ekte hvelv NOT VERIFIED | `packages/contracts/src/vault-v2.ts`, `modules/core/src/vault-v2/resolver.ts`, `modules/tool-gateway/src/{gateway,job-scope,scheduler}.ts` (`orgSecrets`, jobbklasse-scope) | `wpmc5b-vault-v2.test.ts` (150), `wpmc5b-resolver.test.ts` (64), `wpmc5b-gateway.test.ts` (15) |
| K4 miljøvakt | LUKKET HER (kode); fysisk atskilte verter/kontoer/CI er BLOCKED_EXTERNAL (§13) | `packages/contracts/src/vault-v2.ts`, `apps/api/src/vault-v2-wiring.ts`, `modules/tool-gateway/src/infisical-org-vault.ts` | `wpmc5b-startup-wiring.test.ts` (26), `wpmc5b-locator-guard.test.ts` (6), `wpmc5b-infisical-org.test.ts` (23) |
| K5 job-scopet identitet | LUKKET HER (port, fake og leverandørimplementasjon for innlogging); kilde til identitetene er BLOCKED_EXTERNAL (§5) | `modules/core/src/vault-v2/types.ts`, `modules/tool-gateway/src/infisical-org-vault.ts` | `wpmc5b-resolver.test.ts`, `wpmc5b-infisical-org.test.ts` |
| K6 rotasjonsmotor og EV-17 | LUKKET HER (måling, utløsere, kobling, daglig måling); rotasjonsUTFØRELSE mot leverandøren er DEFERRED (§6, §12) | `packages/contracts/src/vault-v2.ts` (`rotationStatus`), `modules/core/src/vault-v2/{registry,ev17}.ts`, `modules/self-modification/src/evolution/credentials.ts`, `apps/api/src/evolution-source.ts` | `wpmc5b-ev17-age.test.ts` (28), `wpmc5b-credential-age.test.ts` (108), `wpmc5b-evolution-credentials.test.ts` (26), `wpmc5b-rotation-sweep.test.ts` (10) |
| K7 sanitert eksport-gate | LUKKET HER (bibliotek, CLI, skall, strukturvakt); ekte prod/staging NOT VERIFIED (§8) | `modules/core/src/vault-v2/export/*.ts`, `apps/api/src/sanitized-export-{cli,main}.ts`, `ops/nas/sanitized-export.sh` | `wpmc5b-export-gate.test.ts` (54), `wpmc5b-sanitized-export-cli.test.ts` (37), `wpmc5b-sanitized-export.test.mjs` (14), `wpmc5b-raw-copy-guard.test.ts` (17) |
| K8 revisjon og signaler | LUKKET HER; MC13a-kroker er IKKE bygget (§14) | `packages/contracts/src/vault-v2.ts`, `apps/api/src/vault-v2-wiring.ts` | `wpmc5b-vault-v2.test.ts`, `wpmc5b-rotation-sweep.test.ts` |
| K9 flagg, wiring og oppstart | LUKKET HER (flagg AV = identisk med main) | `apps/api/src/{vault-v2-wiring,main,worker-main}.ts`, `infra/local/service-env.mjs`, `.env.example` | `wpmc5b-startup-wiring.test.ts` |
| K10 programindeks | LUKKET HER | `config/program/components/{core.contracts,core.db-foundation,core.tool-gateway,ev.evolution-gates}.json` | `program-index.ts report` (ingen nye funn) |
| K11 denne runbooken | LUKKET HER | `docs/runbooks/WPMC5B_VAULT_V2.md` | `wpmc5b-runbook.test.ts` |

Mapping mot gap-analysen: VT1 (tenant-credentials per org, job-scopet identitet) og VT5 (resolver med tenant-/miljø-/status-/jobbklasse-regler) er bygget som kode og kontrakt; VT3 (risikobasert rotasjon) er bygget som måling, utløsere og EV-17-kobling (utførelsen er DEFERRED); VT4 (miljøisolasjon) er bygget som kodevakt (de fysiske delene er EXTERNAL); VT6 (sanitert datagate) er bygget som bibliotek, kommando og strukturvakt.

## 2. Modellen

To tabeller, begge `ORG_OWNED` (RLS `FORCE` med ÉN `FOR ALL`-policy per tabell, med `USING` og `WITH CHECK`; MC8a-klassifisert; `scope-fk-baseline` uendret tom; erasure-dekning `IDENTITY_SCAFFOLD`/`APPEND_ONLY_EVIDENCE`; med i Tier 1-backup):

- `secret_refs`: ett register over hvilke hemmeligheter en organisasjon har, **kun metadata**. `secret_ref_id` (`sref_` + 26 tegn base32, tilfeldig, ugjennomsiktig, aldri avledet av verdien), `tenant_id`, `environment` (`dev|staging|prod|recovery`), `purpose`, `connector_id`, `credential_ref` (et statisk NAVN som tenanten uttrykkelig registrerer), `vault_locator`, `risk_class` (`A|B|C|D|special`), `rotation_max_age_days`, `status`, `allowed_job_classes`, tidsstempler (`created_at`, `last_rotated_at`, `last_used_at`, `status_changed_at`). **Ingen kolonne bærer en verdi.**
- `secret_ref_events`: append-only (UPDATE/DELETE/TRUNCATE avvises også for admin, via triggere med låst `search_path`), kjedet på forrige hendelse; kun faste koder, aktørreferanse og korrelasjon. En utsatt constraint-trigger krever at HVER registrering og HVER statusendring har en hendelse i samme transaksjon.
- **De fire no-mutate-triggerne** (`secret_ref_events_append_only`/`_no_truncate`, `secret_refs_no_delete`/`_no_truncate`) er `ENABLE ALWAYS` (samme mønster som migrasjon 164): de gjelder OGSÅ under `session_replication_role = replica`, så en superbruker kan ikke slette eller tømme registeret eller historikken ved å sette den rollen. `ALTER TABLE ... DISABLE TRIGGER` krever fortsatt eier/superbruker (DDL, synlig i katalogen), og `backup.restore` (kun INSERT) brytes ikke; INSERT- og UPDATE-vaktene er vanlige triggere og følger replikarollen (bevist av test). (Fiksrunde 1, A-L2: den eldre teksten påsto at disse gjaldt uansett, uten å være sant under `replica`.)
- **Tidsvakter (fiksrunde 1, A-M1):** `last_used_at` (den ene kolonnen runtime kan skrive) og `last_rotated_at` må være ENDELIGE tider, ikke før 1970 og ikke mer enn 5 minutter frem i tid (`secret_ref_use_invalid`/`secret_ref_rotation_invalid`, SQLSTATE 23514; også ved registrering og ved fullført rotasjon). `status_changed_at` er databasens (kan ikke settes alene, og et statusskifte overstyrer en oppgitt verdi). En rad som likevel har en ugyldig tid (satt utenom vaktene, f.eks. av en restore) kan repareres av admin til NULL eller en gyldig tid, aldri til en ny ugyldig verdi. Lesing er TOLERANT: en ugyldig nullbar tid er `null` (= ukjent, `stale` i rotasjonsmålingen) og meldes (`mc_vault_v2_secret_ref_invalid`, kun ref-id og kolonnenavn, høyst én linje pr ref og time); en rad som ellers ikke lar seg tolke hoppes over og meldes (`row_invalid`). Ingen enkelt rad kan derfor felle `list`, vurderingene, kalenderforfallet eller nødbremsen for hele tenanten, og et tilbakekall virker alltid.

**Lokatoren** er en PEKER, aldri en verdi: `orgs/<tenant>/<miljø>/<navn>` (tenant `^[a-z0-9][a-z0-9_-]{1,63}$`, navn `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, ingen `..`, ingen absolutte eller ukodede tegn, tegnsett `[A-Za-z0-9._/-]`, tak 200 tegn). Mot Infisical er stien (`secretPath`) `/orgs/<tenant>/<miljø>` og nøkkelen `<navn>`, i miljøet med samme slug. Lokatoren valideres ved registrering (tenant og miljø må samsvare med raden), ved hver bruk og i leverandørleseren (FØR noe nettverkskall). Én bygger og én validator finnes (`buildVaultLocator`/`parseVaultLocator`); en strukturvakt (`wpmc5b-locator-guard.test.ts`) feller enhver annen stibygging.

**Status og overganger** (`active`, `rotation_required`, `rotating`, `revoked`, `retired`): `active` -> `rotation_required` (utløser), `rotation_required|active` -> `rotating` (start), `rotating` -> `active` (fullført, NY og senere `last_rotated_at`), `rotating` -> `rotation_required` (mislyktes), alt levende -> `revoked`, `revoked|levende` -> `retired`. `revoked` og `retired` er endestasjoner. Et tilbakekalt ref styrer fortsatt navnet (faller ALDRI tilbake til den eldre stien); først `retired` frigir navnet og lokatoren (delvis unik indeks på levende rader). Registreringen er alltid `active` og aldri «brukt».

Behandlingsoversikten (`docs/security/PROCESSING_INVENTORY.md`, vakt `d420-processing-inventory`) har en rad for begge tabellene (formål, datakategori, retensjon).

Skrivetilgang: kun `migrate`-tjenestens admin-rolle (CLI-en, §9). Runtime-rollen (`jarvis_app`) kan lese begge tabellene og oppdatere KUN `secret_refs.last_used_at` (kolonne-grant); databasevaktene gjelder uansett (uforanderlig identitet, lovlige statuspar, endelig og begrenset `last_used_at`/`last_rotated_at`, monoton `last_used_at`, ny baseline ved fullført rotasjon). Migrasjonen fjerner FØRST alle rettigheter fra `PUBLIC` og fra appens/definer-rollene og gir deretter kun lesing (og kolonne-UPDATE på `last_used_at`): en tidligere `ALTER DEFAULT PRIVILEGES` på databasen kan dermed aldri gi tenant-runtime bredere tilgang (samme drift-vern som MC5a; bevist av en test som setter default privileges FØR migrasjonen).

**Revisjon og signaler (K8):** faste koder uten verdi, lokator eller PII (lokator kun som kort hash): `vault.ref_registered`, `vault.ref_revoked`, `vault.ref_retired` (registeret), `vault.resolved`, `vault.would_deny`, `vault.denied` (resolveren), `vault.rotation_required`, `vault.rotation_overdue` (rotasjon) og `vault.export_run`, `vault.export_refused` (eksport). Signalporten `VaultSignalSink` har fem slag: `would_deny`, `denied`, `rotation_required`, `rotation_overdue`, `export_refused`; mottakeren i produksjon er en strukturert loggline (ingen MC13a-kode; anbefalte kroker i §14), og en feil i mottakeren kan aldri endre en avgjørelse.

**Rad som ikke lar seg tolke (fiksrunde 2, N-L1).** `created_at` og `status_changed_at` er de eneste kolonnene der en uleselig verdi (`infinity`, `-infinity`, et år utenfor det klienten kan tolke) gjør at HELE raden hoppes over (de nullbare `last_*`-tidene er tolerante, se over). Tilstanden kan kun oppstå etter at databasevaktene er omgått (en restore med triggerne av, `session_replication_role = replica`, en manuell endring); vaktene tillater den aldri. En slik rad er IKKE med i `list`, `stale`, `status`, `sweep` eller nødbremsen (`require-rotation`), og den kan ikke tilbakekalles eller roteres via CLI-en (`show`, `revoke` og `require-rotation --ref` gir exit 3 med `secret_ref_row_invalid`). Eierens verktøy gjør det synlig i stedet for å late som alt er i orden: `list`, `stale` (`--json` får linjen på stderr, så stdout er gyldig JSON), `status --tenant` og `sweep` skriver ÉN `ADVARSEL` med antall og ref-id-er (høyst fem, resten «og N til»; aldri en verdi), og `require-rotation` skriver `NØDBREMSEN HAR IKKE NÅDD ALLE` og gir **exit 3** både som plan og som utført kjøring (de lesbare radene får likevel `rotation_required`: kjøringen stoppes ikke). Resolveren er uendret: `enforce` nekter refet (fail closed, ingen hvelvkall), `observe` bruker den eldre stien. **Reparasjon (eier, utenfor CLI-en):** kjør blokken under som databasens admin-rolle (en superbruker, eller tabellens eier: `set_config` gir tenant-konteksten som FORCE RLS krever). Den slår KUN `secret_refs_update_guard` av og på igjen i samme transaksjon (de fire `ENABLE ALWAYS`-triggerne røres ikke) og setter bare den ugyldige tiden fra hendelseshistorikken: `created_at` = første hendelse, `status_changed_at` = siste; en gyldig verdi står urørt. Kontroller etterpå med `list` og spørringen i neste avsnitt. **DEFERRED på vaktnivå:** databasevakten har ingen reparasjonsvei for disse to kolonnene (den har det kun for `last_*`); det er ikke bygget fordi tilstanden aldri oppstår uten en omgåelse, og reparasjonen er en bevisst, synlig DDL-handling. Prosedyren er bevist av `wpmc5b-fix2-cli` (blokken kjøres ordrett, både som superbruker og som en ren eier-rolle).

```sql
-- vault-v2: reparer-rad
BEGIN;
SELECT set_config('jarvis.tenant_id', '<tenant-id>', true);
ALTER TABLE secret_refs DISABLE TRIGGER secret_refs_update_guard;
UPDATE secret_refs s
   SET created_at = CASE WHEN s.created_at BETWEEN timestamptz '1970-01-01 00:00:00+00' AND clock_timestamp() + interval '5 minutes' THEN s.created_at
                         ELSE (SELECT min(e.occurred_at) FROM secret_ref_events e WHERE (e.tenant_id, e.secret_ref_id) = (s.tenant_id, s.secret_ref_id)) END,
       status_changed_at = CASE WHEN s.status_changed_at BETWEEN timestamptz '1970-01-01 00:00:00+00' AND clock_timestamp() + interval '5 minutes' THEN s.status_changed_at
                                ELSE (SELECT max(e.occurred_at) FROM secret_ref_events e WHERE (e.tenant_id, e.secret_ref_id) = (s.tenant_id, s.secret_ref_id)) END
 WHERE (s.tenant_id, s.secret_ref_id) = ('<tenant-id>', '<ref-id>');
ALTER TABLE secret_refs ENABLE TRIGGER secret_refs_update_guard;
COMMIT;
```

**Restore og `ENABLE ALWAYS TRIGGER` (fiksrunde 2, N-L3; samme mønster som `docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md` §9).** De fire no-mutate-triggerne gjelder også under `session_replication_role = replica`, og det har konsekvenser for restore:
- **Kontroller etter hver migrasjon, restore eller reparasjon** med spørringen under: de fire skal ha `tgenabled = 'A'` (alle andre triggere på de to tabellene er `O`).
- **Tier 1-sikkerhetskopien** (`BackupService.backup`/`restore`: INSERT under `SET LOCAL session_replication_role = replica`) bevarer tilstanden: radene er lik rad for rad, `tgenabled` forblir `A`, og vaktene virker etterpå (bevist av `modules/watchdog/test/wpmc5b-fix2-restore.test.ts`).
- **En DATA-ONLY restore med `pg_dump --data-only --disable-triggers` + `psql`** skriver `ALTER TABLE ... DISABLE TRIGGER ALL` før dataene og `ALTER TABLE ... ENABLE TRIGGER ALL` etter, og det gjør ALLE triggere (også de fire) til vanlige (`tgenabled = 'O'`): etterpå godtas `DELETE FROM secret_ref_events` under `replica` (ALWAYS er tapt uten at noe feiler). Kjør da `ENABLE ALWAYS`-blokken under og kontroller spørringen på nytt. En full `pg_restore` (skjema og data) gjenskaper `ENABLE ALWAYS`; fysisk replikering og `pg_basebackup` (WAL) er upåvirket (ingen triggere kjører).

```sql
-- vault-v2: kontroll-tgenabled
SELECT c.relname, t.tgname, t.tgenabled
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
 WHERE c.relname IN ('secret_refs', 'secret_ref_events') AND NOT t.tgisinternal
 ORDER BY 1, 2;
```

```sql
-- vault-v2: enable-always
ALTER TABLE secret_ref_events ENABLE ALWAYS TRIGGER secret_ref_events_append_only;
ALTER TABLE secret_ref_events ENABLE ALWAYS TRIGGER secret_ref_events_no_truncate;
ALTER TABLE secret_refs ENABLE ALWAYS TRIGGER secret_refs_no_delete;
ALTER TABLE secret_refs ENABLE ALWAYS TRIGGER secret_refs_no_truncate;
```

## 3. Register og resolver

**Krok:** `ToolGatewayOptions.orgSecrets` (en `OrgCredentialResolver`) kalles NØYAKTIG der gatewayen ellers leser verdien (`secrets.get(credentialRef)`), ETTER eier-bindingen, `credential_ref_resolver`, frys og tilbakekalling (ingen av dem er svekket eller omordnet). Interne markører (`internalRefs`) har ingen leverandør-secret og går aldri gjennom den. Uten valget (flagg AV) er gatewayen identisk med main (ingen ekstra kode, ingen ny lesing, ingen ny avslagskode).

**Adressering:** en `sref_`-id, eller et statisk `credential_ref`-navn tenanten uttrykkelig har registrert (unikt blant ikke-avviklede rader per tenant og miljø). Et uregistrert statisk navn er `legacy` (den eldre stien, UENDRET) - eierens egne tenanter og eksisterende refs virker som før til noe uttrykkelig registreres (regel g).

**Regelrekkefølge** (alle fail closed; en resolver som kaster er et avslag i `enforce`): tenant -> miljø (FØR noe identitets- eller hvelvkall) -> `status = active` -> jobbklasse -> lokator valideres på nytt. En kryss-tenant-id gir `ref_not_registered` (RLS skjuler raden); `tenant_mismatch` er det eksplisitte andre laget. Verdien returneres kun til kalleren i minnet (aldri i revisjon, logg, feilmelding eller LLM-kontekst).

**Jobbklasse:** klassen og jobb-id-en ligger i et AMBIENT scope (fiksrunde 1, B-M1; `modules/tool-gateway/src/job-scope.ts`, `AsyncLocalStorage`, samme mønster som `model-scope.ts`) som ALLE nøstede kall arver:
- `ToolGateway.execute()` setter `background_job` med `job_id = task_id` når kallet har en jobbkontrakt (og en org-resolver er koblet på); en transport som selv kaller gatewayen (jobb -> verktøy -> `gateway.execute()`) beholder derfor jobbens klasse i det nøstede kallet.
- `DailyScheduler.start` kjører hvert planlagt sveip (de 28 i api) i `scheduled` med jobbnavnet som `job_id`, KUN etter at oppstarten har aktivert det (`activateScheduledJobScopes`, kalt av `startVaultV2` med `observe`/`enforce`; med flagget AV rører ingenting dette, og `DailyScheduler` og `execute()` er identiske med main).
- **Ytterste skop vinner og kan aldri utvides:** et nøstet kall, en nøstet jobbkontrakt eller kode inne i et sveip kan ikke bytte til en annen (og dermed ikke til en bredere) klasse; to samtidige kjeder ser aldri hverandres skop. Uten jobb og uten sveip i kjeden gjelder prosessens standard (`interactive` i api, `scheduled` i worker). Resolveren bruker `jobScope` først, så `job` (den eldre formen = `background_job`), så standarden; en ugyldig jobb-id er `scope_unavailable` (fail closed).
- Lukket liste: `interactive`, `background_job`, `scheduled`, `code_job`, `ci`. (`code_job` og `ci` tildeles av ingen kode ennå.) Setterne er ikke offentlig API (bare gatewayen og planleggeren kaller dem; en strukturvakt låser det).
- **PARTIAL (ærlig grense):** kun `DailyScheduler`-sveip og jobbkontrakter setter et skop. Andre bakgrunnsløkker (`setInterval` utenfor `DailyScheduler`: f.eks. retensjon, kunnskapssynk, situasjonsbussen) og kode som kaller `ToolGateway` uten en slik kjede kjører med prosessens standardklasse (`interactive` i api). Et ref som KUN tillater `scheduled` er derfor ikke løsbart for dem i api (fail closed). Det motsatte gjelder IKKE (fiksrunde 2, N-L4): `allowed_job_classes=[interactive]` hindrer ikke api-bakgrunnsløkker som ennå ikke har et skop (`apps/api/src/follow-up-push.ts`: tikket kaller `gateway.execute` med identiteten `system`; situasjonsbussen; `ChatJobs.sweepDeliveries`) i å løse refet, for de kjører som `interactive`. **Jobbklassen er en klassifisering, ikke en tillitsgrense:** `jobContract` (og dermed `background_job`) bygges kun av task-løperne (ingen rute, modell eller webhook kan sette den), og en bruker kan bare indirekte starte en task som da kjører som `background_job` innenfor kontraktens `allowed_tools`. Et ref som aldri skal nås av de uskopede løkkene må derfor ikke tillate `interactive` (da er det også borte for direkte chat-bruk); et finere skille krever at løkkene får et eget skop (Q-F, §16).

| Intern avslagskode | Når |
|---|---|
| `ref_not_registered` | refet finnes ikke for tenanten (eller en annen tenants id ble gjettet) |
| `tenant_mismatch` | raden tilhører en annen tenant enn identiteten |
| `environment_mismatch` | raden eller lokatoren er i et annet miljø enn prosessen (avvist FØR noe vault-kall) |
| `ref_not_active` | status er ikke `active` (rotasjon påkrevd/pågår, tilbakekalt, avviklet) |
| `job_class_not_allowed` | jobbklassen står ikke i `allowed_job_classes` |
| `locator_invalid` | lokatoren består ikke valideringen ved bruk |
| `scope_unavailable` | registeret, identiteten eller hvelvet var utilgjengelig (fail closed), eller identitetskilde mangler |
| `value_unavailable` | hvelvet ga ingen brukbar verdi (mangler, skjult plassholder, ugyldig) |

ALLE åtte mappes til den ene klientsikre koden `credential_unavailable` (ingen orakel for hvorfor). Den åttende, `value_unavailable`, er min tilføyelse til de syv i bestillingen (forslag D-2, §16).

**`observe`** beregner alt og reviderer `vault.would_deny` (+ signal) men bruker ALLTID den eldre stien og rører aldri hvelvet eller identiteten. **`enforce`** nekter (`vault.denied`) eller leser verdien via en kortlevd, scope-bundet identitet (én gjentakelse ved `auth_failed` etter at identiteten er ugyldiggjort). `last_used_at` skrives høyst én gang i timen per ref (grov registrering, med `vault.resolved` når den slår til). Resolveren kaster aldri; revisjon og signaler er best effort og kan aldri endre en avgjørelse. **Alle awaits er under tidsgrensen** (standard 10 s: registeroppslag, identitet, hvelv, bruksregistrering, revisjon og signal; fiksrunde 1, B-L4): en hengende database er et avslag i `enforce` (`scope_unavailable`, `stage: registry`) og `legacy` i `observe`, aldri en hengende credential-lesing.

**Hva styringen IKKE dekker (B-L8/B-L9, ærlige begrensninger):** resolveren styrer kun kall som går gjennom `ToolGateway.execute()` (kroken `orgSecrets`). Moduler som leser en `SecretProvider` DIREKTE omgår den: `comms/webhooks/ingest.ts`, `class-d-pipeline.ts:168`, `watchdog.ts:95`, `github-token-provider.ts`, `tasks/coding.ts`, `comms-wiring.ts`, `oidc-wiring.ts` og `vision-runtime.ts`. Et navn som er registrert og tilbakekalt i registeret kan derfor fortsatt leses av disse (eldre sti): registerets `revoke` stopper dem ikke. Stoppen for direkte lesere er eierens `revoke_credential` (kontrollsenteret) for SAMME navn: fra WP-SECFIX3 leser api og worker slike refs gjennom en revokasjonsbevisst leser som leser en tilbakekalt ref som fraværende (fail closed; en lesefeil er også «fraværende»), og et tilbakekall av en hvilken som helst ref i connectorens credential-gruppe stopper hele connectoren i `ToolGateway`, så tilbakekallet virker uten omstart. Unntak (`DEFERRED`/ikke håndhevet; se `docs/runbooks/WPSECFIX3_STOP_CONTROLS.md`): stemmegatewayen er en egen prosess som leser talenøklene fra eget miljø (SECFIX3b; tilbakekall av `JARVIS_DEEPGRAM_API_KEY` og `JARVIS_ELEVENLABS_API_KEY` avvises, `OPENAI_API_KEY` svarer `IKKE:voice_gateway_stt_tts`), den interne business-markøren er unntatt fra leseren (stoppes i gatewayen), og andre prosesser enn api og worker er ikke pakket inn. Bytt eller fjern også verdien hos leverandøren: tilbakekall sletter aldri verdien (CLI-ens `revoke` sier det i planen). `hasSecret()` (tilstedeværelsesvisningen) leser kun den eldre stien (DEFERRED, §13). **Registerfeil i `enforce` (B-L9):** et uregistrert statisk navn er `legacy` KUN når registeret svarer «ingen rad». Svikter selve oppslaget (databasen er nede eller henger), kan resolveren ikke vite om navnet er styrt, og `enforce` nekter DET OGSÅ for uregistrerte navn (fail closed, `scope_unavailable`); `observe` bruker den eldre stien. Det er riktig oppførsel, men betyr at et registerstopp i `enforce` stopper alle credential-lesinger som går gjennom gatewayen, også uregistrerte navn.

**Per-org-verdi og global konfigurasjon (WP-SECFIX3, `DORMANT`).** Med `orgSecrets` på merker gatewayen den løste verdien med kilden (`credential_source`: `org` eller `legacy`; uten valget settes ingen markør, så konteksten er identisk med main). Transportene bruker markøren slik: en `org`-verdi sendes som den er (statisk bearer) og forenes ALDRI med et globalt refresh-token (Dropbox, OneDrive, Outlook, Spotify), og en rotasjon fra en `org`-ref skrives ALDRI til de globale navnene (`JARVIS_MICROSOFT_REFRESH_TOKEN`, `JARVIS_SPOTIFY_REFRESH_TOKEN`): `persist` kalles ikke, loggen får `oauth_refresh_token_persist_rejected` med koden `org_refresh_rotation_not_persisted` (aldri verdien). Uten en org-verdi er oppførselen uendret (paritetstester). **`register` avviser** per-org-registrering for connectorer som ikke kan ha en per-org-verdi uten å røre global konfig: exit 3 FØR databasen (også i dry-run), `avvist: per_org_unsupported:<connector>:<grunn>`, og standard er den kanoniske listen (fail closed). Listen (`PER_ORG_UNSUPPORTED_CONNECTORS` i `packages/contracts/src/vault-v2.ts`; en test låser den mot connector-registeret og mot de globale lesingene i `main.ts` og `worker-main.ts`):
- `refresh_oauth_global` (fornyer via global refresh-/app-konfig): `dropbox`, `onedrive`, `microsoft_outlook`, `spotify`.
- `base_url_global` (sender til en global adresse, så en per-org-verdi ville gått til eierens adresse): `grafana`, `prometheus`, `n8n`, `make`, `jira`, `pipedrive`, `home_assistant`.
- `provider_global` (transporten bruker ETT globalt eier-tilkoblet sett og ignorerer verdien den får): `fiken`, `stripe`, `vipps`, `neonomics`, `wallester`.

**Ikke vurdert (`NOT VERIFIED`):** connectorer der verdien er et attributtpar (f.eks. telegram chat-id, twilio sid og avsender, sentry org-slug, vercel team-id, cloudflare konto-id, whatsapp telefon-id, telnyx avsender, kling og higgsfield nøkkelpar, trello api-nøkkel) og Google-familien (klientappen er global med vilje; refresh-token er per bruker). **`DORMANT`:** utfallet «per-org-verdi» kan ikke oppstå i drift før en kilde til maskinidentiteter finnes (BLOCKED_EXTERNAL/MC9: `observe` bruker alltid den eldre stien, og `enforce` uten kilde nekter styrte refs), så dette er en vakt før døren åpnes. Eksisterende registreringer for listede connectorer stoppes ikke i kjøretid (kun nye avvises): sjekk med `ops/nas/vault-refs.sh list` (kolonnen `connector=` og `statisk ref=`) og avvikle en slik med `retire` hvis den finnes (ikke kontrollert mot NAS-databasen).

## 4. Miljøvakten

| Verdi av `JARVIS_MC_VAULT_V2` | Oppførsel |
|---|---|
| usatt, tom eller `off` | AV: ingen databaselesing, ingen ny rute, ingen endring i `ToolGateway`-baner (frosne tomme objekter) |
| `observe` | resolveren beregner og reviderer `vault.would_deny`; eldre sti brukes alltid; ingen miljøendring på leverandørleseren (kun en advarsel i startloggen hvis `INFISICAL_ENV` er usatt eller avviker: forhåndsvisning av det `enforce` ville nektet) |
| `enforce` | styrte refs løses via per-org-hvelvet; `INFISICAL_ENV` MÅ være EKSPLISITT satt og lik `JARVIS_ENV`; den eldre `InfisicalSecretProvider` bindes til det eksplisitte, validerte miljøet (`setEnvironment`) i stedet for `INFISICAL_ENV \|\| "dev"` |
| alt annet (`Enforce`, `true`, `1`, med mellomrom) | api OG worker nekker å starte (kode 1); meldingen bærer kun problemkoden, aldri verdien |

Med flagget PÅ MÅ `JARVIS_ENV` være nøyaktig `dev`, `staging`, `prod` eller `recovery` (ingen trim, ingen store bokstaver, **ingen alias: `production` er ugyldig**; mangler eller ukjent stopper oppstarten), og med `enforce` MÅ `INFISICAL_ENV` være **eksplisitt satt** og lik `JARVIS_ENV`: usatt eller tom er `vault_infisical_env_missing` (den eldre leseren er ellers `dev` som standard, og `enforce` ville stille flyttet ALLE uregistrerte hemmeligheter til et annet Infisical-miljø enn de ligger i), avvik er `vault_infisical_env_mismatch`. Med `observe` er begge kun advarsler (§10, §13). Startproblemene er en lukket liste (de har bevisst ikke `_v2_` i navnet: den strukturen er reservert til `authority_v2_`/`class_d_v2_`): `vault_mode_invalid`, `vault_environment_missing`, `vault_environment_invalid`, `vault_infisical_env_missing`, `vault_infisical_env_mismatch`. Advarsler (kun logg): `infisical_env_differs_from_jarvis_env` og `infisical_env_missing_for_enforce` (observe: forhåndsvisning med `legacy_env_from`/`legacy_env_to`, kun miljønavn, `effect: ingen_endring_i_observe`), `vault_unconfigured`, `identity_source_not_configured`. Binder `enforce` den eldre leseren til et ANNET miljø enn det den hadde, logges `legacy_env_rebound` (`from`, `to`; kun miljønavn); med kravet over er det en sikkerhetslinje som normalt er tom. Oppstarten sjekker også at migrasjon 174 er kjørt (`secret_refs` og `secret_ref_events` kan leses; ellers stopper prosessen; databasefeilen i meldingen går gjennom loggredaksjonen og kuttes til 200 tegn).

**Forsvar i dybden:** (1) resolveren avviser en rad eller lokator i feil miljø FØR identitet og hvelv; (2) `InfisicalOrgVaultReader` er bundet til ÉTT miljø og avviser feil miljø, ugyldig lokator, feil scope, utløpt identitet og ugyldig tokenform FØR noe nettverkskall (fake-hvelvet i testene ser NULL kall); (3) en strukturvakt feller all lokator- og stibygging utenom den ene byggeren. En prod-ref i en dev/staging-prosess (og omvendt) avvises altså både i resolveren og i provider-laget. Den fysiske atskillelsen (egne verter/kontoer/CI, egne Infisical-prosjekter per miljø) er EXTERNAL (§13).

## 5. Job-scopet identitet

Porten `MachineIdentityProvider.acquire(scope)` gir en kortlevd `IdentityGrant` for NØYAKTIG ett scope (`{ tenant_id, environment, job_class, job_id? }`, nøkkelen er `JSON([tenant, miljø, jobbklasse, job_id|null])`). Token pr scope: maks 15 minutter (`ORG_IDENTITY_MAX_TOKEN_MS`), fornyes 60 sekunder før utløp, single-flight (samtidige kall deler ÉN innlogging), bufret pr scope, **aldri delt mellom scope**, aldri serialisert, logget eller skrevet til disk (`#private`-felt; `toJSON` viser kun scope). Bevis: to samtidige jobber i ulike org/miljø får aldri hverandres identitet eller token; en utløpt eller tilbakekalt identitet gir avslag (`scope_unavailable`), aldri fallback til en bredere identitet.

**Fiksrunde 1 (B-L1, B-L2, B-L3):** (1) bufferet ryddes: en utløpt oppføring slettes ved oppslag, utløpte fjernes og antallet kappes (512, eldste først) ved innsetting, så en jobb-id pr kall (`job_id` er del av scope-nøkkelen) ikke lar det vokse uten grense. (2) NEGATIV CACHE pr scope-nøkkel: et avslått innloggingsforsøk huskes i 30 s (tilbakekalt, 400/401/403) eller 5 s (forbigående: nettverk, 5xx, ugyldig svar), så 25 kall mot en tilbakekalt identitet gir høyst ÉTT forsøk pr vindu; et vellykket forsøk fjerner oppføringen, og en annen scope-nøkkel (annen jobb, klasse eller tenant) er uberørt. (3) Klienthemmeligheten ligger i ES-`#private` felt (kilden `StaticIdentityCredentialSource`, leverandøren og resolveren): `util.inspect` (også med `customInspect: false` og `showHidden`), `JSON.stringify`, `String()`, malstrenger og en dyp traversering av objekter som holder dem (gatewayen, `VaultV2Runtime`) viser den aldri (kanarie-test).

Leverandørimplementasjonen (`InfisicalMachineIdentityProvider`) logger inn per identitet via universal auth (det eneste endepunktet jeg har lest i offisielt sammendrag) og trenger en `IdentityCredentialSource` (clientId/clientSecret per scope). **Produksjonskilden finnes IKKE (BLOCKED_EXTERNAL/MC9)**: eieren oppretter én identitet per organisasjon og miljø i Infisical og en megler leverer dem kortlevd. Uten kilde nekter `enforce` styrte refs (`scope_unavailable`, fail closed) og `observe` virker fullt ut. Jobbkontrakten er IKKE endret (`OrgRuntimeContext` og org-/miljø-fan-out er MC9).

## 6. Rotasjon: tabell, utløsere og måling

`rotationStatus({ risk_class, last_rotated_at, now, policy })` er ren og tabelltestet. Maks-alder (Day-1-tabellen) og varselvindu:

| Klasse | Maks-alder (dager) | Varselvindu (dager) |
|---|---|---|
| A | 365 | 30 |
| B | 180 | 21 |
| C | 90 | 14 |
| D | 30 | 7 |
| special | ingen (aldri kalender) | ingen |

D er finans (30 dager). En kortere frist vinner alltid (tabellen, radens egen `rotation_max_age_days` og et eventuelt leverandørkrav): en frist kan strammes, aldri lempes. `special` (root/recovery) er ALDRI blind kalenderrotasjon (kun testet prosedyre og to-person) og merkes `special`. Grenser: alder = maks er `due_soon`, over maks er `overdue`, over 2 × maks er `stale`; manglende, ugyldig eller fremtidig (over 5 minutter) baseline og ukjent klasse er `stale` (verste antakelse, aldri `ok`).

**Kalenderen er en måling, ikke en sperre** (eieren er suveren, D-41): `overdue`/`stale` revideres (`vault.rotation_overdue`, høyst én gang per 23 timer per ref: terskelen er 23 og ikke 24, så et daglig sveip med klokkejitter melder hver dag og ikke annenhver; dedupen leser kun GYLDIGE `assessed_at` i fast ISO-form og høyst 5 minutter frem i tid, så en forhåndsbesatt rad med en fjern dato aldri slår av meldingen) og vises i EV-17, men nekter aldri en oppløsning. **Hendelsesutløsere** setter derimot `status = rotation_required` (statusendring, hendelse, revisjon `vault.rotation_required` og signal i SAMME transaksjon), og et ref som ikke er `active` løses ikke: `leak`, `owner_change`, `offboarding`, `permission_change`, `incident_suspected`, `tenant_change`. Fra `rotation_required` går veien via `start-rotation` til `complete-rotation` med ny baseline (§9).

**Utførelse mot leverandøren er DEFERRED:** endepunktet for rotasjon av vilkårlige tenant-nøkler er ikke bekreftet, så koden skriver aldri en verdi i hvelvet. Eieren bytter verdien i Infisical og registrerer fullføringen (`complete-rotation`). Det eksisterende eier-verktøyet `infisical.rotate_secrets` (WP-E1, klasse D, allowlistede rotasjons-id-er) er den eneste eksisterende utførelsesveien; ingen kobling mellom et `secret_ref` og en rotasjons-id er bygget (DEFERRED). Ingen egen rotator og ingen ny cron-motor: den daglige målingen (`rotationSweep`) rir på det EKSISTERENDE daglige credential-sveipet (`connector-health-sweep`) og kun for eierens tenant (org-fan-out er MC9). **Fiksrunde 1 (A-L9):** målingen kjører ETTER helsesveipet (i `finally`: også når helsesveipet feiler) og er under en tidsgrense på 60 s (`failed: TimeoutError`), så en hengende spørring aldri holder det daglige sveipet. **Nødbremsen** (`require-rotation`, B-L5) behandler hvert ref i sin egen transaksjon: et ref som ikke lenger kan flyttes (`transition_illegal`/`ref_not_found`) telles som `skipped`, en uventet feil som `failed` (exit 3), og ett ref avbryter aldri resten; en plan med en feilet rad utføres ikke.

## 7. EV-17-koblingen (målt alder)

`modules/self-modification/src/evolution/credentials.ts` har fått en port `CredentialAgeSource` (additivt; `assessCredential` er UENDRET). `PgCredentialAgeSource` (core) leser levende rader i prosessens miljø for tenanten, kobler dem til tilkoblinger på `connector_id` ELLER statisk ref (de verste radene vinner) og `applyMeasuredAge` oversetter målingen til en `expires_at` slik at `assessCredential` selv gir `ok`, `expiring_soon` (risikoklassens varselvindu, ikke de faste 24 timene) eller `expired`. En hendelsesstyrt rotasjon (`rotation_required`/`rotating`) og `overdue`/`stale` er `expired`; `special` har ingen kalenderfrist. En ref UTEN rad får det UENDREDE tilstandsobjektet (differensialtest; teksten «Utløpsdato er ikke målt» står uendret). En kilde som kaster eller svarer feil form gir aldri en fabrikkert alder: seksjonen blir `ATTENTION` med feilklassen (aldri meldingsteksten).

**Hva EV-17 fortsatt IKKE måler:** leverandørens egen utløpsdato (kun alderen siden siste REGISTRERTE rotasjon, ikke verifisert mot leverandøren); refs uten rad; andre tenanter enn eierens (MC9); levetiden til et OAuth-samtykke og fornyelsesfeil utover tilkoblingens helse; og selve rotasjonsutførelsen. Registrerte refs på tilkoblinger som ikke er konfigurert i den eldre stien telles i en egen linje (ikke vurdert). `configured`-visningen i tilkoblingsregisteret leser fortsatt kun den eldre stien (MC6a).

## 8. Sanitert eksport (VT6)

Den ENESTE veien en tenants data forlater produksjon mot staging. Kilde: prod, READ ONLY, tenantens RLS-kontekst, kun `business`-tenants. Mål: staging (aldri dev, prod eller recovery). Reglene:

1. **Miljøvakt FØR noe leses eller skrives:** eksport kun når prosessen kjører med `JARVIS_ENV=prod` og målet er `staging`; innlasting kun med `JARVIS_ENV=staging`. Et avslag reviderer `vault.export_refused` (best effort) og gir signalet `export_refused`.
2. **Lukket allowlist** (tabellen under): alt annet avvises; en NY tabell er ikke eksporterbar før den er klassifisert i `allowlist.ts` (en test krever at hver tabell er ORG_OWNED eller USER_OWNED i skjemaklassifiseringen). Allowlisten har versjon og avtrykk; en fil laget under en annen allowlist avvises (`allowlist_stale`).
3. **Pseudonymisering** med et saltet HMAC (32 tilfeldige byte per kjøring; HMAC-SHA-256 over type og verdi): samme verdi gir samme pseudonym i hele eksporten (relasjoner holder), men saltet kan ikke oppgis utenfra (ingen flagg, ingen miljøvariabel), skrives aldri noe sted og nullstilles etterpå: ingen reidentifisering, og to eksporter kan ikke kobles. Alle pseudonymer har et SYNTETISK format som aldri kan være ekte (e-post på `example.invalid`, telefon med landskode 0, organisasjonsnummer og kontonummer med ledende nuller). To ulike verdier med samme pseudonym feller eksporten (`pseudonym_collision`).
4. **Fritekst fjernes, aldri «skannes og slippes gjennom»** (navn lar seg ikke oppdage). Lukkede verdier utenfor settet feller eksporten (`closed_value_violation`, kun `tabell.kolonne` i meldingen).
5. **Skanning av hele utdata** FØR noe skrives: `scanStructuredForSecrets`/`scanForSecrets` (den ene hemmelighetsskanneren) og PII-detektorene (e-post, telefon, organisasjonsnummer, personnummer/kontonummer, kortnummer, IBAN). Ethvert treff feller eksporten. Syntetiske verdier og typede kolonner (tidsstempel) skannes ikke som tekst.
6. **Revisjon:** `vault.export_run` skrives FØR filen frigis (en revisjonsfeil gir ingen fil); innlasting skriver `vault.export_run` (fase `import`) i samme transaksjon som radene.
7. **Innlasting** er UBETRODD inndata: skjema, nøkler, miljøer, allowlist-avtrykk, kontrollsum (sha256 over kanonisk JSON), hver rad og verdi (pseudonymer MÅ være syntetiske), nøyaktig én tenant, og ny skanning. Alt skrives i ÉN transaksjon, uten overskriving (`target_conflict`), med parameteriserte, faste INSERT-setninger bygget fra allowlisten.

**Medlemskapets epoke er IKKE med** (fiksrunde 1, A-M2b): `person_tenants.membership_epoch` er en server-eid teller som databasevakten øker og som sesjoner binder seg til, så en import skal aldri skrive den. Eksportfilen har ingen epoke (en fil som bærer den avvises som `column_not_allowlisted`), og staging får databasens standardverdi for hver rad (en egen historikk). Et heltall finnes derfor ikke lenger som behandling eller kolonnetype i den lukkede ordlisten.

| Tabell | Kolonne | Behandling |
|---|---|---|
| `tenants` | `tenant_id` | pseudonym (tenant_id) |
| `tenants` | `name` | pseudonym (org_name) |
| `tenants` | `kind` | lukket sett (person\|business) |
| `tenants` | `created_at` | tidsstempel |
| `people` | `person_id` | pseudonym (person_id) |
| `people` | `display_name` | pseudonym (person_name) |
| `people` | `created_at` | tidsstempel |
| `person_tenants` | `person_id` | pseudonym (person_id) |
| `person_tenants` | `tenant_id` | pseudonym (tenant_id) |
| `person_tenants` | `role` | lukket sett (owner\|member\|delegate) |
| `person_tenants` | `status` | lukket sett (invited\|active\|suspended\|revoked) |
| `person_tenants` | `status_reason` | fjernes (erstattes av "[fjernet]") |
| `person_tenants` | `status_changed_at` | tidsstempel |
| `person_tenants` | `org_roles` | lukket sett, liste (owner\|viewer_auditor\|system\|admin\|finance\|marketing\|developer\|support\|operator) |
| `person_tenants` | `limits` | fjernes (erstattes av {}) |
| `person_tenants` | `valid_from` | tidsstempel |
| `person_tenants` | `valid_to` | tidsstempel |
| `person_tenants` | `updated_at` | tidsstempel |
| `organizations` | `org_id` | pseudonym (entity_id) |
| `organizations` | `tenant_id` | pseudonym (tenant_id) |
| `organizations` | `name` | pseudonym (org_name) |
| `organizations` | `created_at` | tidsstempel |
| `organizations` | `legal_name` | pseudonym (org_name) |
| `organizations` | `registration_id` | pseudonym (org_number) |
| `organizations` | `jurisdiction` | lukket form (^[A-Z]{2}$) |
| `organizations` | `ownership_relation` | lukket sett (owner_controlled\|external) |
| `organizations` | `lifecycle_state` | lukket sett (active\|suspended\|offboarding\|archived\|delete_pending\|deleted) |
| `organizations` | `lifecycle_changed_at` | tidsstempel |
| `organizations` | `owner_person_id` | pseudonym (person_id) |
| `organizations` | `security_tier` | fjernes (erstattes av null) |
| `organizations` | `updated_at` | tidsstempel |
| `business_units` | `business_unit_id` | pseudonym (entity_id) |
| `business_units` | `tenant_id` | pseudonym (tenant_id) |
| `business_units` | `name` | pseudonym (unit_name) |
| `business_units` | `status` | lukket sett (active\|archived) |
| `business_units` | `budget_profile` | fjernes (erstattes av null) |
| `business_units` | `created_at` | tidsstempel |
| `business_units` | `updated_at` | tidsstempel |

En eksportfil er ubetrodd inndata: tabell- og kolonnenavn fra filen gjengis i et avslag kun etter skanning (en hemmelighetsliknende nøkkel redigeres), med bare `[A-Za-z0-9_]` (resten blir `?`) og høyst 40 tegn.

Avslagskoder (lukket liste, aldri en verdi eller lokator): `source_environment_not_prod`, `target_environment_invalid`, `import_environment_not_staging`, `tenant_not_found`, `tenant_not_exportable`, `table_not_allowlisted`, `column_not_allowlisted`, `closed_value_violation`, `secret_detected`, `pii_detected`, `pseudonym_collision`, `artifact_invalid`, `artifact_environment_mismatch`, `allowlist_stale`, `row_limit_exceeded`, `target_conflict`, `io_error`.

**Strukturvakt** (`wpmc5b-raw-copy-guard.test.ts`): hele repoet skannes (uavhengig av store/små bokstaver) etter `pg_dump`/`pg_dumpall`/`pg_restore`/`pg_basebackup`/`pg_export_snapshot`, `pgcopydb`, `pgloader`, `COPY ... TO` (også sitert og skjema-kvalifisert tabellnavn og flere linjer mellom `COPY` og `TO`), `COPY (SELECT ...)`, `\copy`, `CREATE SUBSCRIPTION` og `postgres_fdw`/`dblink`; hver omgått form har en positiv kontroll i selvtesten; HVER fil med et treff er begrunnet (backup- og restore-verifisering, kommentarer) og en ny fil feller testen. Vakten stopper en feil kodevei i repoet, ikke en eier som kjører `pg_dump` for hånd. **Kjente begrensninger:** tidsstempler beholdes nøyaktig (ikke direkte identifikatorer, men kan hjelpe en som har prod-tilgang til å koble); radene er begrenset til 20 000 per tabell og filen til 64 MiB; kun de fem tabellene over er eksporterbare (tenant-data som minne, meldinger og verktøyhistorikk er fritekst og eksporteres aldri).

## 9. CLI-er (`ops/nas/vault-refs.sh` og `ops/nas/sanitized-export.sh`, kjører i `migrate`-tjenesten)

**Register** (`ops/nas/vault-refs.sh <kommando>`). Kun metadata; ALLE skrivende kommandoer er en DRY-RUN uten typet `--confirm` (operasjonen kjøres i en transaksjon som RULLES TILBAKE, så reglene og databasevaktene er de faktiske). **Fiksrunde 1 (A-L3):** FØR tilbakerullingen kjøres `SET CONSTRAINTS ALL IMMEDIATE`, så de UTSATTE constraint-triggerne (hendelseskravet: registrering/statusskifte uten hendelse) evalueres i dry-run og gir samme avvisning (exit 3) som en ekte kjøring; den eldre teksten sa at databasevaktene i dry-run var de faktiske, men en utsatt vakt ble aldri kjørt før `COMMIT`, som dry-run bytter ut med `ROLLBACK`. `--confirm` er ref-id for operasjoner på ett ref, ellers tenant-id. Planen skrives først etter at reglene har godtatt inndata (en verdi-lignende tekst gjentas aldri). Exit: `0` ok/dry-run, `2` feil bruk/feil bekreftelse, `3` avvist av reglene eller databasen (også en nødbrems-kjøring med en feilet rad; en plan med en feilet rad utføres ikke). **Fiksrunde 2 (N-L1):** `require-rotation` (`--all`, `--connector`, `--credential-ref`) gir også exit 3, som plan og som utført kjøring, når en rad ikke lot seg tolke og dermed ikke er nådd (`NØDBREMSEN HAR IKKE NÅDD ALLE`; de lesbare radene får likevel `rotation_required`); `list`, `stale`, `status --tenant` og `sweep` skriver da en `ADVARSEL` med antall og ref-id-er. Se «Rad som ikke lar seg tolke» i §2.

| Kommando | Virkning |
|---|---|
| `status` | flaggets modus og miljøvakt; med `--tenant`: tellinger per status, miljø og rotasjon. `migrate`-tjenesten får `INFISICAL_ENV` fra `.env` (fiksrunde 2, N-L2), så `status` viser de samme konfigurasjonsproblemene som api og worker (uten den viste den en falsk `vault_infisical_env_missing` med `enforce`) |
| `list` | refene med rotasjonsstatus (aldri lokator) |
| `show` | ett ref med hendelser (lokatoren vises KUN her) |
| `stale` | rotasjonsrapport; `--json` gir `vault-stale-report/v1` uten navn, formål, statisk ref og lokator |
| `register` | registrerer et ref (`--last-rotated <ISO>` eller `--rotation-unknown`: ukjent baseline = `stale`). **WP-SECFIX3:** avviser per-org-registrering for connectorer med global refresh-/app-konfig, global adresse eller global leverandørkonfig (exit 3 FØR databasen, også i dry-run: `per_org_unsupported:<connector>:<grunn>`; listen står i §3) |
| `require-rotation` | hendelsesutløser for ett ref, en connector, en statisk ref eller alle |
| `start-rotation` | refet løses ikke mens verdien byttes |
| `complete-rotation` | ny baseline (`--rotated-at`); refet løses igjen |
| `fail-rotation` | kravet står |
| `revoke` | løses aldri igjen; navnet faller aldri tilbake til den eldre stien. Gjelder det et ref med statisk navn, sier planen at dette KUN stopper per-org-oppslaget: den eldre verdien og leverandørens nøkkel er uendret (direkte `SecretProvider`-lesere, §3), så kall tilbake nøkkelen også (`revoke_credential` for samme navn: det stopper både verktøykallene og de direkte leserne i api og worker, §3; bytt/fjern også verdien hos leverandøren, B-L8) |
| `retire` | registreringen er slutt; navnet og lokatoren frigis. **Et ref MED statisk navn krever i tillegg `--confirm-name <NAVN>`** (B-L7): navnet går tilbake til den eldre stien (uregistrert, ikke styrt), og for et TILBAKEKALT ref er da den lekkede legacy-verdien i bruk igjen helt til den er byttet eller fjernet. Et ref uten statisk navn frigir ikke noe til den eldre stien og tar ikke flagget (det avvises); et allerede avviklet ref er en no-op |
| `sweep` | kalenderforfall: `vault.rotation_overdue` (aldri en statusendring) |

**Sanitert eksport** (`ops/nas/sanitized-export.sh <kommando>`): `allowlist` (viser tabellen over og avtrykket; ingen database), `export` (`--tenant`, `--target-environment staging`; med `--confirm <tenant>` og `--out <fil>` skrives filen med modus 0600, uten overskriving, og fjernes hvis kjøringen feiler; stdout i containeren er KUN filen) og `import` (`--in <fil>` gis på stdin; `--confirm <eksport-id>`). Begge er dry-run uten `--confirm`. Eksport kjøres i prod-stacken, innlasting i staging-stacken (hver sin `.env`).

## 10. Utrulling: AV -> observe -> enforce (og hva eieren ser i revisjonen)

| Trinn | Gjør | Eieren ser (revisjon `audit_events`, signaler i loggen) |
|---|---|---|
| 0. AV | ingenting (standard) | ingenting nytt |
| 1. Forberedelse | kjør `migrate` (migrasjon 174); sett `JARVIS_ENV=prod` (ikke `production`); **flytt/kopier de eldre (uregistrerte) hemmelighetene til Infisical-miljøet = `JARVIS_ENV` (eierhandling, §13): `enforce` flytter den eldre leseren dit, og i dag leser den `dev` som standard**; `ops/nas/vault-refs.sh status --tenant <eier>`; registrer refs med `register` (dry-run først) | `vault.ref_registered` (id, miljø, klasse, formål, lokator-hash, aktør); aldri verdi eller lokator |
| 2. observe | sett `JARVIS_MC_VAULT_V2=observe` i `.env` og start api og worker på nytt | `vault.would_deny` (kode, miljø, jobbklasse, ref-id, lokator-hash) for hver bruk som `enforce` ville nektet; atferden er uendret; `vault.rotation_overdue` fra det daglige sveipet; EV-17 viser målt alder; **startloggen forhåndsviser omkoblingen: `mc_vault_v2_warning` med `infisical_env_missing_for_enforce` (INFISICAL_ENV usatt: den eldre leseren er `dev`) eller `infisical_env_differs_from_jarvis_env`, med `legacy_env_from`/`legacy_env_to` (kun miljønavn)**; ingen atferdsendring |
| 3. Gjennomgang | kjør `stale`; rett opp refs, jobbklasser og miljøer til `vault.would_deny` er tomt for forventet bruk; fjern advarselen i startloggen ved å sette `INFISICAL_ENV` til samme miljø som `JARVIS_ENV` (etter at hemmelighetene ligger der) | ingen uforklarte `would_deny`, ingen `infisical_env_*`-advarsel |
| 4. enforce (kun etter eierhandlingene i §13) | verdiene ligger i hvelvet, identitetskilden er koblet, `INFISICAL_ENV` er EKSPLISITT satt og lik `JARVIS_ENV` (usatt eller tom = `vault_infisical_env_missing`, avvik = `vault_infisical_env_mismatch`: api og worker avslutter med kode 1, kun koden i meldingen); sett `enforce` og start på nytt | `vault.resolved` (høyst én gang i timen per ref), `vault.denied` (kode, ref-id; klienten ser kun `credential_unavailable`); `legacy_env_rebound` (`from`, `to`) i loggen hvis bindingen endrer leserens miljø |

Observe og enforce er separate steg med separat revisjon: observe bevarer all eldre atferd.

## 11. Rollback

Sett `JARVIS_MC_VAULT_V2=off` (eller fjern linjen) og start api og worker på nytt: resolveren, EV-17-kilden, den daglige målingen, jobbskopet rundt planlagte sveip og miljøbindingen av den eldre leseren er borte; **registeret blir liggende** (kun data; ingenting leser det med flagget AV). Migrasjon 174 er forover-only (ingen DROP/RENAME): eldre kode ignorerer tabellene. Registrerte refs som var styrt faller da tilbake til den eldre stien fordi resolveren ikke kjører (dette er en tilsiktet konsekvens av AV, ikke av `retired`). En eksportfil som allerede er laget kan ikke trekkes tilbake: slett den og la staging-databasen gjenopprettes fra egen kilde.

**Gjenoppretting av databasen (fiksrunde 2, N-L3).** Registeret og hendelsene er med i Tier 1-sikkerhetskopien, og de fire `ENABLE ALWAYS`-triggerne (§2) taper seg stille ved en vanlig data-restore med `--disable-triggers`. Etter en restore, en slik innlasting eller en migrasjon: kjør kontrollspørringen `-- vault-v2: kontroll-tgenabled` (§2); er noen av de fire triggerne `O` i stedet for `A`, kjør blokken `-- vault-v2: enable-always` (§2) og kontroller på nytt. Tier 1-restoren (`BackupService`) bevarer `A` og trenger ingen reparasjon. En rad som ikke lar seg tolke etter en restore (uleselig `created_at`/`status_changed_at`): se «Rad som ikke lar seg tolke» i §2.

## 12. Infisical: kapabilitetsmatrise og hva som er `unverified`

**Verifisering (2026-12-10):** `infisical.com` er IKKE nåbar fra byggemaskinen (`WebFetch` feilet med `getaddrinfo ENOTFOUND`), så jeg har kun lest SØKESAMMENDRAG av offisiell dokumentasjon (`VERIFIED_OFFICIAL_SEARCH_SNIPPET`, samme ord som MC5a): universal auth-innlogging (`POST /api/v1/auth/universal-auth/login`: `clientId` og `clientSecret` gir `accessToken` og `expiresIn`; tokenet utløper etter identitetens TTL uten automatisk fornyelse), lesing av én hemmelighet (`GET /api/v4/secrets/{navn}` med `viewSecretValue`, `expandSecretReferences`, `includeImports`; spørreparameterne for miljø, sti og prosjekt er ikke synlige i sammendraget og repoets v3 raw er deprecated), prosjektroller (subject `secrets`, handlingene `describeSecret`/`readValue`, betingelser på `environment`, `secretPath`, `secretName`, `secretTags`, operatorene `$eq`/`$ne`/`$in`/`$glob`), Secret Rotation V2 (opprett/hent/oppdater finnes; `rotate-secrets` er sett for noen leverandørtyper, ikke bekreftet for en vilkårlig tenant-nøkkel) og prosjekt-/miljø-API-ene (`POST /api/v1/projects`, miljø per prosjekt; mapper og identitetsmedlemskap er ikke bekreftet). Kun innloggingen og tilgangsstyringen er markert `VERIFIED_OFFICIAL_SEARCH_SNIPPET`; ALT annet er `unverified` og testet bare mot den lokale fake-serveren (en modell av det repoet allerede antar, ikke et bevis).

| Kapabilitet | Status | Risiko | Verifisering |
|---|---|---|---|
| Innlogging pr identitet (universal auth, POST /api/v1/auth/universal-auth/login) | IMPLEMENTED | - | VERIFIED_OFFICIAL_SEARCH_SNIPPET |
| Lese verdi (GET /api/v3/secrets/raw/{navn} med secretPath) | IMPLEMENTED | D | unverified |
| Skrive/slette verdi | DEFERRED | - | n/a |
| Tilgangsstyring pr sti/miljø (project roles med describeSecret/readValue og betingelser på environment/secretPath) | DEFERRED | - | VERIFIED_OFFICIAL_SEARCH_SNIPPET |
| Rotasjon (Secret Rotation V2) | DEFERRED | - | unverified |
| Provisjonering (prosjekter, miljøer, mapper, maskinidentiteter, roller, medlemskap) | DEFERRED | - | unverified |

(Matrisen er `INFISICAL_ORG_VAULT_CAPABILITIES` i kode; en test låser at denne tabellen og koden er like.) Konkrete antakelser du må vite: Infisical-miljøets slug er prosessmiljøets navn; en secret-skjult plassholder (`<hidden-by-infisical>`) leveres aldri som verdi; `secretPath` og `expandSecretReferences` (satt til av) støttes i din versjon; leseren følger ingen redirect, gjentar aldri et kall på 5xx og returnerer kun faste feilkoder (`environment_mismatch`, `scope_mismatch`, `invalid_locator`, `invalid_value`, `auth_failed`, `forbidden`, `unreachable`, `http_error`, `invalid_response`) pluss «finnes ikke» (`absent`), aldri leverandørens tekst. Per D-41 er tilgangsstyring og provisjonering `DEFERRED`, ikke stille utelatt: eieren setter dem opp i Infisical (§13), og koden håndhever miljø, tenant og scope uavhengig av det.

## 13. NOT VERIFIED, BLOCKED_EXTERNAL og DEFERRED (samlet)

**NOT VERIFIED (alt er kun kjørt mot embedded Postgres og en lokal fake):** at v3 raw, `secretPath` og `expandSecretReferences` (av) virker mot din Infisical-versjon; innloggingens kroppsformat og standard-TTL; migrasjon 174 på NAS-databasen (migrate-tjenesten); oppstarten i compose med flagget PÅ; CLI-ene via `docker compose run migrate`; en ekte sanitert eksport prod -> staging; det daglige sveipet i det kjørende systemet.

**BLOCKED_EXTERNAL (eierhandlinger):**
1. Sett `JARVIS_ENV=prod` i NAS-ens `.env` (ikke `production`) FØR flagget slås på; sjekk at ingenting annet leser verdien `production`.
1b. **Flytt/kopier de eldre (uregistrerte) hemmelighetene til Infisical-miljøet = `JARVIS_ENV` FØR `enforce`, og sett `INFISICAL_ENV` eksplisitt til samme miljø (B-M2).** Den eldre `InfisicalSecretProvider` leser i dag `INFISICAL_ENV || "dev"`; `enforce` binder den til `JARVIS_ENV` (og nekter å starte uten et eksplisitt, likt `INFISICAL_ENV`). Ligger de eldre hemmelighetene fortsatt i `dev` mens prosessen er `prod`, blir alle uregistrerte navn «ikke satt» (`credential_unavailable`) i det øyeblikket `enforce` slås på. `observe` forhåndsviser dette i startloggen (§10).
2. Opprett atskilte Infisical-miljøer/prosjekter per miljø (prod, staging, dev) og en maskinidentitet per organisasjon og miljø (universal auth) med minste rett (kun lesing av `/orgs/<tenant>/<miljø>`), og velg hvordan identitetene leveres kortlevd (megler; kilden kobles i `main.ts`/`worker-main.ts` via `vaultV2OrExit(..., { identity })`).
3. Flytt hver verdi til lokatoren i det riktige miljøet (roter, ikke kopier), og registrer deretter refet.
4. Fysisk atskilte verter, kontoer og CI for dev/staging/prod (VT4 resten); egne databaser per miljø; staging-stacken må ha `JARVIS_ENV=staging`.
5. Eksporter og last inn først mot en kastbar staging-database; slett eksportfilen etterpå.

**DEFERRED/PARTIAL:** jobbklassen settes kun av `DailyScheduler`-sveip og jobbkontrakter (§3: andre bakgrunnsløkker i api kjører med prosessens standardklasse, `interactive`; jobbklassen er en klassifisering, ikke en tillitsgrense, N-L4); en reparasjonsvei i databasevakten for `created_at`/`status_changed_at` (§2: reparasjonen er eierens DDL-handling); direkte `SecretProvider`-lesere omgår resolveren (§3; `revoke_credential` stopper dem likevel i api og worker, unntatt stemmegatewayens talenøkler: `DEFERRED` SECFIX3b); per-org-registrering er avvist for 16 connectorer med global konfig (§3), mens attributtpar-connectorer og Google-familien ikke er vurdert for per-org-bruk (`NOT VERIFIED`) og eksisterende registreringer for de listede connectorene ikke stoppes i kjøretid (kun nye avvises; sjekk med `list`, avvikle med `retire`); skriving, sletting og rotasjon av verdier mot leverandøren (D-41: ikke stille utelatt, kun ikke verifisert); tilgangsstyring og provisjonering i Infisical; kobling mellom `secret_ref` og rotasjons-id for `infisical.rotate_secrets`; org-/miljø-fan-out i sveip og `OrgRuntimeContext` i jobbkontrakten (MC9); tilkoblingsregister og livssyklus-kaskade (MC6a); UI (MC11); MC13a-kroker (§14); flytting av eksisterende verdier (EXTERNAL); `configured`-visningen for styrte refs; rotasjonsmåling for andre tenanter enn eierens; tidsstempelgrovkorning i eksporten.

## 14. Anbefalte MC13a-kroker (ikke bygget)

Signalporten `VaultSignalSink` har i dag kun en loggmottaker. Når hook-pakken bygges anbefales: `would_deny` og `denied` (resolveren, med tenant, miljø og jobbklasse) som varsel for gjentatte avslag på samme ref (mulig forsøk på kryss-tenant eller kryss-miljø); `rotation_required` (utløsere) som varsel til eieren; `rotation_overdue` (daglig måling) som påminnelse; `export_refused` som sikkerhetshendelse (alle avslag, spesielt `source_environment_not_prod` og `pii_detected`/`secret_detected`); og et `vault.denied`-mønster mot identitetsutløp. Hooken må binde tenanten og kan aldri endre en avgjørelse.

## 15. Begrensninger (ærlige forbehold)

- Resolveren løser kun refs som er REGISTRERT; uregistrerte statiske navn går den eldre stien for alltid (regel g). `enforce` beskytter derfor kun styrte refs.
- Kilden til maskinidentiteter finnes ikke; `enforce` uten den nekter alle styrte refs.
- Observe-modus skriver en `vault.would_deny`-rad per bruk (kan bli mange for en hyppig tilkobling); `last_used_at` er bevisst grov (en gang i timen).
- Den daglige rotasjonsmålingen kjører kun i api og kun for eierens tenant, og kun når det eksisterende daglige credential-sveipet kjører.
- Registeret kan ikke avgjøre om verdien i hvelvet faktisk er rotert: `last_rotated_at` er det eieren registrerer.
- Pseudonymene har ulik kapasitet fordi formatet må være syntetisk og aldri kan ligne en ekte verdi: navn 32 bit (`Org <8 hex>`), organisasjonsnummer 10^8, telefon 10^10 og kontonummer kun 10^6 (seks frie sifre). To ulike verdier som får samme pseudonym FELLER hele eksporten (`pseudonym_collision`: aldri en stille sammenslåing); for en tenant med svært mange kontonumre kan det derfor bli nødvendig å utvide formatet. Allowlisten bruker i dag ingen kontonummerkolonne.
- Eksporten skriver tidsstempler uendret (INFO, Q-D) og dekker kun fem tabeller; en eksport av meldinger, minne eller verktøyhistorikk er med vilje ikke mulig. Medlemskapets epoke er ikke med (server-eid; staging får standardverdien).
- Direkte `SecretProvider`-lesere omgår resolveren, og registerfeil i `enforce` nekter også uregistrerte navn (§3, B-L8/B-L9). Eierens `revoke_credential` stopper de direkte leserne i api og worker (WP-SECFIX3), men ikke stemmegatewayen (`docs/runbooks/WPSECFIX3_STOP_CONTROLS.md`).
- Jobbklassen er en klassifisering, ikke en tillitsgrense (fiksrunde 2, N-L4): `allowed_job_classes=[interactive]` hindrer IKKE api-bakgrunnsløkker som ennå ikke har et skop (`apps/api/src/follow-up-push.ts`: tikket kaller `gateway.execute` med identiteten `system`; situasjonsbussen; `ChatJobs.sweepDeliveries`) i å løse refet, for de kjører som `interactive`. `jobContract` bygges kun av task-løperne. «Fail closed» gjelder kun refs som KUN tillater `scheduled`. Q-F i §16.
- En rad som ikke lar seg tolke (uleselig `created_at`/`status_changed_at`, kun etter en omgåelse av databasevaktene) er ikke med i `list`, `stale`, `status`, `sweep` eller nødbremsen og kan ikke tilbakekalles eller roteres via CLI-en; CLI-en sier fra (advarsel, og exit 3 for `require-rotation`), og reparasjonen er eierens DDL-handling (§2, DEFERRED på vaktnivå).
- Lokator-aliasing (INFO): to refs i ulike tenanter eller miljøer kan ikke peke på samme lokator (lokatoren bærer tenant og miljø og er unik blant levende rader), men to refs i samme tenant kan ha ulike navn som eieren selv lar peke på samme verdi i hvelvet; registeret kan ikke se det.
- Observe-modus og tidsgrensene: en hengende database gir `legacy` etter høyst 10 s pr oppslag (B-L4), ikke en hengende lesing; en vedvarende databasefeil gjør hvert oppslag i observe 10 s tregere til databasen er oppe igjen.

## 16. Forslag til beslutninger, spørsmål og matriselinjer (føres av lead/arkitekt; ført i de delte dokumentene av DOCW7, se «Føring» nederst)

**Beslutninger (D-forslag):**
- **D-1 (D-64-porten):** `CORE_DEPENDENCY_DECISION_REQUIRED=false`; Infisical er akseptert (D-35) som lagring for verdier; registeret, policyen, scope-modellen, revisjonen og rotasjonen er `JARVIS_CANONICAL`; leverandøren er `HYBRID_WITH_CLEAR_AUTHORITY` bak `OrgVaultReader` og `MachineIdentityProvider`.
- **D-2 (åttende avslagskode):** `value_unavailable` er lagt til de syv avslagskodene i bestillingen (hvelvet ga ingen brukbar verdi); alle åtte gir den ene klientsikre koden `credential_unavailable`.
- **D-3 (flaggets tomme streng):** en tom streng tolkes som usatt (= `off`), som MC4a/MC7 og compose-mønsteret; kun eksakt `off`/`observe`/`enforce` er gyldige, alt annet stopper api og worker.
- **D-4 (strengt miljø):** med flagget PÅ må `JARVIS_ENV` være nøyaktig `dev|staging|prod|recovery` (ingen `production`-alias); `INFISICAL_ENV` må være EKSPLISITT satt og lik `JARVIS_ENV` i `enforce` (fiksrunde 1, B-M2: usatt er `vault_infisical_env_missing`; i `observe` kun en forhåndsvisende advarsel).
- **D-5 (kalender er måling):** kalenderforfall måles og revideres men nekter aldri (D-41); kun hendelsesutløsere setter `rotation_required` og nekter. `special` har aldri kalender.
- **D-6 (styrt navn):** et uttrykkelig registrert statisk navn er styrt; en nektelse faller aldri tilbake til den eldre stien; kun `retired` frigir navnet.
- **D-7 (identitetskilde):** kilden til maskinidentiteter er BLOCKED_EXTERNAL/MC9; uten kilde nekter `enforce` styrte refs (fail closed).
- **D-8 (eksport):** kun prod -> staging, kun `business`-tenants, fem klassifiserte tabeller, fritekst fjernes, saltet HMAC forkastes, hele utdata skannes; `vault.export_run` skrives før filen frigis.
- **D-9 (daglig måling):** rotasjonsmålingen rir på det eksisterende `connector-health-sweep` (ingen ny planlegger, ingen endring i oppgavefamilielistene); fiksrunde 1: etter helsesveipet og under en tidsgrense (A-L9).
- **D-10 (jobbklasse som ambient scope, B-M1):** jobbklassen og jobb-id-en bæres i et `AsyncLocalStorage`-scope satt av `ToolGateway.execute()` (jobbkontrakt) og `DailyScheduler` (planlagt sveip, kun med vault v2 PÅ); nøstede kall arver det, ytterste skop vinner og kan aldri utvides; flagg AV er identisk med main.
- **D-11 (eksplisitt INFISICAL_ENV, B-M2):** `enforce` krever et eksplisitt `INFISICAL_ENV` lik `JARVIS_ENV` (kode `vault_infisical_env_missing`/`vault_infisical_env_mismatch`); `legacy_env_rebound` logges hvis bindingen endrer leserens miljø; eierhandling før `enforce`: flytt/kopier de eldre hemmelighetene til Infisical-miljøet = `JARVIS_ENV`.
- **D-12 (eksport uten epoke, A-M2b):** `person_tenants.membership_epoch` er server-eid og er ikke med i eksporten (staging får standardverdien); en import skriver den aldri.
- **D-13 (oppstartskoder uten `_v2_`, A-M2c):** `_v2_` er reservert til `authority_v2_`/`class_d_v2_` (navnevakten `wpmc7-fix1-boundary` 5(b)); kodene er `vault_mode_invalid`, `vault_environment_missing`, `vault_environment_invalid`, `vault_infisical_env_missing`, `vault_infisical_env_mismatch`.
- **D-14 (tidsvakter og tolerant lesing, A-M1):** `last_used_at`/`last_rotated_at` må være endelige og begrenset (23514), en forgiftet rad kan repareres av admin, og lesing er tolerant (ugyldig nullbar tid = ukjent, aldri et kast).

**Spørsmål (Q-forslag):** Q-A: hvordan leveres maskinidentitetene kortlevd (megler, hvem eier den, MC9)? Q-B: skal `secret_ref` kobles til `infisical.rotate_secrets`-rotasjons-id-er for utførelse (D-klasse), og i så fall hvem godkjenner? Q-C: skal tenant-tabeller utover de fem klassifiseres som eksporterbare (og hvilke har ingen fritekst)? Q-D: skal tidsstempler grovkornes i eksporten? Q-E: skal `observe` samle `would_deny` per ref og time i stedet for per bruk? Q-F (fiksrunde 2, N-L4): skal bakgrunnsløkkene utenfor `DailyScheduler` (`setInterval`: `follow-up-push`, situasjonsbussen, `ChatJobs.sweepDeliveries`, retensjon, kunnskapssynk) få et eget `scheduled`-skop, slik at `allowed_job_classes` kan skille dem fra interaktiv bruk?

**Matrise-/ledger-linjer (forslag):** VT1 (tenant-credentials per org og job-scopet identitet): bygget, DORMANT, kilde til identiteter BLOCKED_EXTERNAL. VT3 (risikobasert rotasjon): måling, utløsere og EV-17 bygget; utførelse DEFERRED. VT4 (miljøisolasjon): kodevakter bygget; fysisk atskillelse EXTERNAL. VT5 (resolver): bygget, observe/enforce, NOT VERIFIED mot ekte hvelv. VT6 (sanitert datagate): bygget, NOT VERIFIED mot ekte prod/staging.

**Føring (DOCW7, 2026-12-16):** pakken er merget (PR #64), og forslagene over er nå ført i de delte dokumentene; rubrikken over beskriver tilstanden da runbooken ble skrevet. Runbookens egne id-er (D-1 til D-14, Q-A til Q-F og VT-linjene) er IKKE repoets nummer og står uendret; resten av avsnittet sier hvor hver er ført. **Beslutninger:** repoets D-520 i `docs/DECISIONS_AND_ASSUMPTIONS.md` har punkt 1 til 14 i samme rekkefølge som D-1 til D-14 her (punktnummeret er runbookens D-nummer, så `D-1` her er ikke repoets D-1). **Spørsmål:** repoets Q-117 i `docs/OPEN_QUESTIONS.md` har Q-A til Q-F som punkt 1 til 6 i samme rekkefølge, pluss to tilføyde punkter (7: når `observe` blir `enforce`, og 8: atskilte Infisical-miljøer, kontoer og identiteter); punkt 1 til 6 er «lead-avgjort (D-497)», punkt 7 og 8 er «eier» (at `observe` skal kjøre minst en uke før `enforce` er leads tillegg i punkt 7, ikke byggerens: den står ikke i §3 til §15). **Matriselinjer:** VT1, VT3, VT4, VT5 og VT6 står i `docs/CLOSURE_MATRIX_HF1_HF2.md` §15 (`DORMANT`, `CODE_FIXED`, `PARTIAL`, `DEFERRED`, `BLOCKED_EXTERNAL`; NOT VERIFIED). **Funn:** JARVIS-174 (forbeholdene) og JARVIS-175 (det som gjenstår) i `docs/remediation/FINDINGS_LEDGER.md`, med oppdaterte rader for JARVIS-138, JARVIS-148, JARVIS-162, JARVIS-166 og JARVIS-172. **Eierhandlinger:** N50 og E19 i `docs/OWNER_ACTIONS_HF1_HF2.md` §14. Føringen er ingen verifikasjon: ingenting i pakken er kjørt mot NAS eller en ekte Infisical.
