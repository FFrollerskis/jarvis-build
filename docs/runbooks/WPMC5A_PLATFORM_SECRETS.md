# WP-MC5a: plattformens hemmelighetsregister, platform-vault og egen DB-rolle (HF3 MC-5 del a)

**Status (2026-12-01): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES OG EN LOKAL FAKE INFISICAL-SERVER - IKKE KJØRT MOT NAS-en OG IKKE MOT EN EKTE INFISICAL-INSTANS. INGENTING ER `VERIFIED`. DORMANT: bryteren `JARVIS_PLATFORM_VAULT` er AV.**
Branch `claude/wp-mc5a-platform-secrets` (base `main` = `66bdc08a`). Beslutninger føres av lead/arkitekt (forslag i §13); denne grenen rører ikke `DECISIONS_AND_ASSUMPTIONS.md` eller andre delte dokumenter. **Fiks-runde 1 (2026-12-02)** har innarbeidet to uavhengige reviews: revisjonsvern mot skygging og samme-transaksjon-binding, lukket tjenestevokabular og radtak, strammere rollevakter, rotasjon synlig også for `not_migrated`, herding av Infisical-leseren og en levende separasjonsvakt i `migrate`. Hva som fortsatt IKKE er bevist står i §11-§12.
`CORE_DEPENDENCY_DECISION_REQUIRED=false` (D-64-porten er kjørt: Infisical er allerede valgt som hvelv, D-35; registeret, policyen, revisjonen og rotasjonsmodellen er Jarvis-eide og bak porten `PlatformSecretProvider`; ingen ny leverandør). **Migrasjoner: 172 og 173. Flagg: `JARVIS_PLATFORM_VAULT` (AV).**
Statusord: LUKKET HER / PARTIAL / DEFERRED / NOT VERIFIED / BLOCKED_EXTERNAL / `unverified` (leverandørfakta jeg ikke har fått bekreftet).

## 1. Oversikt

| Krav | Status | Hvor | Test |
|---|---|---|---|
| K1 `platform_secret_registry` (kun metadata) | LUKKET HER | `modules/core/src/db/migrations/172_platform_secret_registry.sql`, `173_platform_secret_audit.sql` | `mc5a-platform-registry-schema.test.ts` (46), `mc5a-platform-secrets-core.test.ts` (45) |
| K2 PLATFORM-klassifisering og egen DB-rolle `jarvis_platform` | LUKKET HER | samme migrasjoner; `modules/core/src/services/platform-role.ts` | `mc5a-platform-registry-schema.test.ts` C/D (ekte Postgres), `mc5a-platform-role.test.ts` (19), `mc5a-platform-db-isolation.test.ts` (3) |
| K3 `PlatformSecretRegistry` (CRUD, revisjon, rotasjon, stale) | LUKKET HER | `modules/core/src/platform-secrets/{registry,rotation,stale,validate}.ts` | `mc5a-platform-registry.test.ts` (46, ekte Postgres) |
| K4 `PlatformSecretProvider` (port + Infisical) | LUKKET HER mot fake-server; leverandørfakta `unverified` / NOT VERIFIED | `modules/core/src/platform-secrets/{provider-port,access,reconcile}.ts`, `modules/tool-gateway/src/infisical-platform-provider.ts` | `mc5a-infisical-platform-provider.test.ts` (59), `mc5a-platform-vault.test.ts` (37), `mc5a-platform-vault-e2e.test.ts` (9) |
| K5 deterministisk idempotent seed | LUKKET HER (kjøres aldri automatisk); verdiflyttingen er BLOCKED_EXTERNAL (§5) | `modules/core/src/platform-secrets/seed.ts` | `mc5a-platform-seed.test.ts` (18), `mc5a-platform-seed-db.test.ts` (7), `mc5a-platform-seed-drift.test.ts` (10) |
| K6 isolasjonsbevis (api/worker får aldri plattformnøkler) | LUKKET HER; flytting av infra-verktøy til Platform Plane = DEFERRED (MC9) | `infra/local/service-env.mjs`, `infra/local/docker-compose.yml`, `apps/api/src/platform-vault-wiring.ts` | `mc5a-platform-vault-wiring.test.ts` (24), `remediation-2-compose-isolation`, `d212`, `d240`, `d339` (utvidet) |
| K7 rotasjon/stale klar til EV-17 | LUKKET HER (rene funksjoner + filkontrakt + CLI); koblingen i `evolution-source.ts` = DEFERRED (§7) | `modules/core/src/platform-secrets/{rotation,stale,ev17}.ts` | `mc5a-platform-ev17-contract.test.ts` (8) |
| K8 flagg og wiring | LUKKET HER (flagg AV = identisk med før; differensialtest) | `apps/api/src/{platform-vault-wiring,platform-secrets-runtime,platform-secrets-cli,platform-secrets-main}.ts`, `ops/nas/platform-secrets.sh` | `mc5a-platform-vault-wiring.test.ts` B, `mc5a-platform-secrets-cli.test.ts` (28), `ops/nas/test/platform-secrets.test.mjs` (7) |
| K9 denne runbooken | LUKKET HER | `docs/runbooks/WPMC5A_PLATFORM_SECRETS.md` | `mc5a-platform-runbook.test.ts` |

Mapping mot gap-analysen: VT2 (platform-vault + register) og VT3 (risikobasert rotasjon) er bygget som kode og kontrakt; RT3 (tenant-workeren skal ikke kunne nå plattformens rot-credentials) er bevist for env, DB-privilegier og compose, men infra-verktøyene ligger fortsatt i api til MC9 (se avsnittet om isolasjonsgjeld i §9).

## 2. Modellen

**Tre tabeller, alle klassifisert `PLATFORM` (MC8a), ingen RLS (privilegier er isolasjonen):**

- `platform_secret_registry`: én rad per plattformhemmelighet, KUN metadata. `platform_secret_id` = `<miljø>.<slug>` (prefikset MÅ være miljøet), `environment` (dev/staging/prod/recovery), `category` (identity/db/deploy/host/dns/backup/monitoring), `display_name`, `purpose`, `owner_role` (platform_owner/platform_operator/recovery_custodian), `storage` (`platform_vault` = verdien ligger i platform-vault; `host_env` og `offline_escrow` = rot-hemmeligheter som ikke kan ligge i vaulten de beskytter), `vault_path` + `vault_key` (en PEKER, aldri en verdi; kun for `platform_vault`; `vault_key` er maks 64 tegn totalt), `legacy_ref` (NAVNET på miljøvariabelen verdien ligger i i dag) og `legacy_removed_at`, `allowed_services` (1-6 navn fra det LUKKEDE tjenestevokabularet `platform-plane`, `migrate`, `deploy-pipeline`, `infisical`, `postgres`, `langfuse`; en tenant-runtime-tjeneste gir egen feilkode `tenant_runtime_service`, et ukjent navn `unknown_service`; en ny tjeneste krever en ny migrasjon), `risk_class` (A/B/C/D/special), `rotation_policy` (max_age/event_driven/provider_specific/runbook_only), `max_age_days_override` (kun stramming), `break_glass_policy`, `status` (active/not_migrated/rotation_due/retired), `rotation_due_reason`, `last_rotated_at`, `last_used_at`/`last_used_by_service`, `retired_at`, `version`, opprettet/endret-av.
- `platform_rotation_policy`: A 365 / B 180 / C 90 / D 30 dager (HF3 §5.4). Taket er STRUKTURELT (CHECK): policyen kan strammes, aldri lempes over planens verdier. En endring av `max_age_days` krever en `rotation_policy_changed`-revisjonsrad (årsakskode `class_<klasse>`, for eksempel `class_d`) i samme transaksjon (fiks 1).
- `platform_secret_audit`: append-only revisjon (trigger mot UPDATE/DELETE/TRUNCATE; platform-rollen har kun INSERT og SELECT). Revisjonskravet er **eksistens-, versjons- og transaksjonsbundet, ikke innholdsbundet** (fiks 1): en utsatt constraint-trigger (`platform_secret_registry_audit_required`) nekter commit av en registerendring uten en revisjonsrad for NØYAKTIG den nye versjonen, av en hendelsestype som passer endringen (en ny rad krever `registered`; en endring krever én av `updated`, `rotation_required`, `rotated`, `migrated`, `legacy_removed`, `retired`, `used`), satt inn i SAMME transaksjon (kontrollert på radens `xmin`: en rad fra en tidligere transaksjon teller ikke, og en rad satt inn bak et SAVEPOINT avvises; tjenestelaget bruker derfor aldri SAVEPOINT rundt revisjonsinnsettingen, en kjent begrensning). Funksjonen har fast `search_path` og skjemakvalifiserte navn (en TEMP-tabell med samme navn kan ikke skygge revisjonstabellen), og en tilsvarende trigger gjelder `platform_rotation_policy`. **Det revisjonen IKKE beviser:** at radens INNHOLD (aktør, tidspunkt `at`, felt) er sant. Platform-rollen skriver både registeret og revisjonen, `at` er tjenestelagets (injiserbare) klokke, og en forfalsket eller baklengs-datert rad aksepteres; tillitsnivået er det samme som for tenant-revisjonen `audit_events`, uten hash-kjede. Revisjon er en databasevakt mot GLEMT revisjon, ikke manipulasjonsvern mot en kompromittert plattformrolle. En NEKTET bruk (`use_denied`) revideres med en årsak fra en LUKKET liste (`PLATFORM_DENIAL_REASONS`: `unknown_secret`, `environment_mismatch`, `retired`, `not_migrated`, `not_in_vault`, `no_vault_reference`, `service_not_allowed`, `not_available`); `recordDenied` avviser alt annet, og fasadens nektelsestype er utledet fra listen.

**Begrenset kapasitet, forsvar i lag (ikke et bevis; fiks 1):** ingen bytea/json/jsonb og ingen ubegrenset fri tekst; HVER tekstkolonne har en CHECK (lukket mengde eller smalt mønster med lengdegrense). Alle id-lignende kolonner har dessuten et radtak: ingen sammenhengende bokstav-/sifferrad på 25 tegn eller mer (`vault_path`, `created_by`/`updated_by`, revisjonens aktør, kilde, tjeneste, task og session, årsakskoder); `vault_key` og `legacy_ref` er maks 64 tegn totalt med en strammere radgrense på 16 store bokstaver og sifre; navn og formål har ordtak 24; tjenestefeltene er et lukket vokabular. Kodelaget (`validateRegistration`) bruker de samme mønstrene (teksten står ordrett i begge; en test låser at de ikke driver) og skanner i tillegg med den felles hemmelighetsskanneren (`scanForSecrets`, utvidet med en regel for enhver ubrutt bokstav-/siffer-rad på 32 tegn eller mer, uavhengig av sifre) og en formsjekk, også for aktør (id, kilde, task, session, reviewer) og tjenestenavn; en kanonisk UUID med bindestreker er unntatt (person-identifikator). Se §12 for hva dette IKKE beviser.

**Rolle `jarvis_platform`:** NOLOGIN gruppe, NOSUPERUSER/NOBYPASSRLS/NOCREATEDB/NOCREATEROLE/NOREPLICATION, uten foreldre. Grants: `SELECT, INSERT` på registeret og revisjonen, kolonne-`UPDATE` kun på muterbare kolonner (aldri id, miljø, opprettet), `SELECT` + kolonne-`UPDATE` på policytabellen. Aldri DELETE/TRUNCATE/REFERENCES/TRIGGER. INGEN privilegier på noen annen tabell i skjemaet og ingen EXECUTE på DEFINER-funksjonene. Et LOGIN-medlem med eget passord opprettes av `ensurePlatformRole` i `migrate` (kun med bryteren på), med SCRAM-verifier (aldri klartekstpassord i DDL) og uten medlemskap i `jarvis_app`/`jarvis_definer`. `ensurePlatformRole` NEKTER (kaprer aldri) en eksisterende rolle med det navnet som er medlem av `jarvis_app`/`jarvis_definer` eller som ikke allerede er et plattformmedlem (`platform_role_user_in_app_role`, `platform_role_user_exists_not_platform`), og fjerner alle andre medlemskap enn `jarvis_platform` (også innebygde som `pg_read_all_data`); `jarvis_runtime` er reservert (kan ikke brukes som plattform-bruker), og `ensureRuntimeRole` nekter å gjøre `jarvis_platform` eller et plattformmedlem til runtime-rolle. En eksisterende gruppe-rolle `jarvis_platform` gjenhevdes som NOLOGIN uten privilegier av migrasjonen, og `assertPlatformRoleSafe` avviser en tilkobling med noe effektivt medlemskap utover `jarvis_platform` (`extra_membership:<navn>`).

## 3. Hvorfor `jarvis_app` ikke kan lese registeret

`jarvis_app` (og LOGIN-medlemmet `jarvis_runtime`, som er rollen api og worker faktisk kobler til som) har ingen vei til de tre tabellene, bevist på ekte Postgres (`mc5a-platform-registry-schema.test.ts` C):

1. `REVOKE ALL ... FROM PUBLIC` og ingen GRANT til `jarvis_app` (verken tabell eller kolonne), ingen ACL-oppføring med runtime-rollen; migrasjonene gjør i tillegg en eksplisitt `REVOKE ALL ... FROM jarvis_app, jarvis_definer` (en no-op uten drift, testet mot forhåndssatte default privileges i en annen database).
2. Ingen `SECURITY DEFINER`-funksjon leser tabellene, og `jarvis_definer` har ingen GRANT på dem (MC8a-linten `platform_app_access` og `definer_access_*` låser det).
3. `SET ROLE jarvis_platform` fra runtime-rollen gir permission denied (runtime-rollen er ikke medlem).
4. api og worker beviser det selv ved oppstart når bryteren er på (`guardTenantRuntimeFromPlatform`, §4): tabell-/kolonneprivilegier (inkl. arv og PUBLIC) og medlemskap (`MEMBER`, ikke bare arv: et NOINHERIT-medlem kan `SET ROLE`) kontrolleres mot den ekte tilkoblingen, og en plattformnøkkel i miljøet stopper oppstarten FØR noe databasekall. Vakten er bevist ikke-vakuøs: et grant (tabell, kolonne eller PUBLIC) gjør den rød.
5. Tredjepartsrollene (`infisical_app`, `langfuse_app`) kan koble til `jarvis`-databasen (PUBLIC beholder CONNECT der) men har ingen privilegier på plattformtabellene, og plattformrollen kan IKKE koble til infisical/langfuse-databasene (`mc5a-platform-db-isolation.test.ts`).

## 4. Bryteren og hva hver prosess gjør

`JARVIS_PLATFORM_VAULT`: KUN den eksakte verdien `on` slår noe på. Usatt, tom, `off`, `ON`, ` on`, `true` og skrivefeil er AV. **AV = ingen oppstartsvakt, ingen pool, ingen lesing av plattformnøkler (heller ikke om de skulle stå i miljøet), ingen logglinje og ingen nye oppstartskrav** (migrasjonene 172/173 kjører derimot uavhengig av bryteren: tabellene og klynge-rollen `jarvis_platform` opprettes alltid, expand-only og ubrukt, så AV er identisk i atferd, ikke byte-lik på databasenivå): atferden er identisk med før pakken (differensialtest i `mc5a-platform-vault-wiring.test.ts` B med en pool som kaster ved all tilgang). Eneste lesing av bryteren i `apps/api/src` er `platform-vault-wiring.ts` (en test låser det).

| Prosess | Bryter AV | Bryter PÅ |
|---|---|---|
| `api`, `worker` | ingenting | `guardTenantRuntimeFromPlatform` rett etter `assertRuntimeRoleSafe`: miljøvakt + katalogvakt (2 spørringer), fail closed. Ingen plattform-pool, ingen registerbruk, ingen hvelvbruk. |
| `migrate` (engangsjobb, admin) | ingenting | `bootstrapPlatformRole`: oppretter/oppdaterer plattformens LOGIN-rolle fra `JARVIS_PLATFORM_DB_*` (idempotent; aldri passordet i loggen; ugyldig konfig = én logglinje med FASTE KODER og migreringen fortsetter). |
| Plattform-CLI (`ops/nas/platform-secrets.sh`, i `migrate`-tjenesten) | avslutter med kode 5 (DORMANT) uten å åpne noe | åpner egen pool som plattformrollen (`assertPlatformRoleSafe`: ikke superuser/BYPASSRLS, medlem av `jarvis_platform` og uten andre effektive medlemskap, ikke av `jarvis_app`/`jarvis_definer`). |

**Hvem får hvilke nøkler (compose er generert fra `infra/local/service-env.mjs`, en test låser likheten):**

| Nøkkel | api | worker | voice | browser | migrate |
|---|---|---|---|---|---|
| `JARVIS_PLATFORM_VAULT` (bryter, ikke hemmelig) | ja | ja | nei | nei | ja |
| `JARVIS_PLATFORM_DB_USER`, `JARVIS_PLATFORM_DB_PASSWORD` | NEI | NEI | NEI | NEI | ja |
| `INFISICAL_PLATFORM_URL`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_PROJECT_ID`, `_ENV` | NEI | NEI | NEI | NEI | ja |
| `INFISICAL_PROJECT_ID`, `INFISICAL_CLIENT_ID` (tenant-hvelvets identifikatorer, ikke hemmeligheter; kun for separasjonsvakten, fiks 1) | ja | ja | nei | nei | ja |

Plattformnøklene står i `NEVER_IN_RUNTIME` og i `PLATFORM_ENV`. Ærlig forbehold: `migrate` har både admin-databasepassordet og plattformnøklene i miljøet (en vertskjørt engangsjobb, aldri en lyttende tjeneste, ingen ny compose-tjeneste i denne pakken). En egen Platform Plane-tjeneste (MC9) er den rene løsningen. **Separasjonsvakten (fiks 1, B-M1):** plattform-CLI-en kjører i `migrate`, så vakten som avviser en plattformkonfigurasjon som peker på tenant-hvelvet må se tenant-hvelvets identifikatorer der: `migrate` får derfor `INFISICAL_PROJECT_ID` og `INFISICAL_CLIENT_ID` (identifikatorer, ikke hemmeligheter), mens tenant-hvelvets klienthemmelighet bevisst IKKE er i `migrate` (samme klient-id er samme identitet). En test filtrerer miljøet til nøyaktig det `migrate` får og viser at identisk prosjekt eller klient avvises; uten disse to nøklene var vakten stille virkningsløs i driftsveien.

## 5. Eierhandlinger: verdiflyttingen er DIN handling (BLOCKED_EXTERNAL)

Koden kan ikke og skal ikke opprette Infisical-prosjekter, maskinidentiteter eller flytte ekte verdier. Eksakt sjekkliste (samme tekst som CLI-en skriver ut etter `seed --confirm`; en test låser at de er like):

### S1. Opprett et SEPARAT Infisical-prosjekt for plattformen
Ikke tenant-prosjektet. Miljøer med slug dev, staging og prod (slug = plattformmiljøets navn); recovery er et fjerde miljø som INFISICAL_PLATFORM_ENV også tillater, og opprettes bare hvis du registrerer recovery-oppføringer. Ett prosjekt per miljøgrense hvis du vil ha fysisk skille (HF3 §6.1).

### S2. Opprett mappene registeret refererer til
/dns, /cloud, /deploy og /db i hvert miljø (en mappe må finnes før noe kan skrives dit).

### S3. Opprett en NY maskinidentitet (universal auth) for plattformen
Egen identitet, ikke tenant-leserens. Minste rettighet: bare describeSecret (metadata) frem til MC9 kobler verdilesing (resolve); readValue gis først da, begrenset til miljø og sti. Ingen tilgang til tenant-prosjektet. Sett IP-begrensning hvis mulig (plan-krav for betingelser er ikke verifisert).

### S4. Legg plattformens nøkler kun i host-miljøet til migrate
INFISICAL_PLATFORM_URL, _CLIENT_ID, _CLIENT_SECRET, _PROJECT_ID, _ENV, JARVIS_PLATFORM_DB_USER, JARVIS_PLATFORM_DB_PASSWORD (minst 24 tegn, unikt) og JARVIS_PLATFORM_VAULT=on. ALDRI i api- eller worker-miljøet.

### S5. Kjør migrate og kontroller rollen og hvelvet
ops/nas/platform-secrets.sh status og verify-vault. Begge må være grønne før noe flyttes.

### S6. Kjør seed (tørrkjøring først)
ops/nas/platform-secrets.sh seed --environment prod, deretter --confirm <miljø>. Oppføringene starter som not_migrated; ingenting rører en verdi.

### S7. Flytt verdiene i platform-vault: roter, ikke kopier
For hver oppføring med lagring platform_vault: opprett en NY verdi hos leverandøren, legg den på oppgitt sti og nøkkel i Infisical, og kjør mark-migrated <id>. Kommandoen verifiserer at verdien finnes (metadata) og setter rotasjonsgrunnlaget.

### S8. Bekreft rot-hemmelighetene som blir i host-miljøet
For hver oppføring med lagring host_env eller offline_escrow: bekreft at verdien er rotert eller nyopprettet og lagret på planlagt sted, og kjør mark-migrated <id> --owner-confirmed. special-oppføringer roteres bare etter testet prosedyre.

### S9. Fjern den gamle kopien først når MC9 er gjort
Infra-verktøyene leser fortsatt den gamle miljøvariabelen i api (se tabellen over isolasjonsgjeld). Fjern den fra .env og service-env når verktøyene er flyttet til Platform Plane, og kjør confirm-legacy-removed <id>.

### S10. Sett opp rotasjonsrutinen
Kjør stale ukentlig og lever rapporten til EV-17 når koblingen finnes (DEFERRED). Inntil da: les rapporten selv og kjør mark-rotated <id> etter hver rotasjon.

Rekkefølgen S1-S6 kan gjøres uten risiko (ingenting flyttes). S7 er den første handlingen som rører en ekte credential, og den er din. S9 er bevisst sist: å fjerne den gamle kopien før MC9 ville knekke infra-verktøyene.

## 6. CLI (`ops/nas/platform-secrets.sh <kommando>`, kjører i `migrate`-tjenesten)

**Ingen kommando leser, skriver, sletter eller viser en hemmelighetsverdi.** Verdier flyttes av deg i Infisical. `mark-migrated` for en vault-oppføring bekrefter KUN at verdien finnes (metadata; forespørselen ber leverandøren skjule verdien) før rotasjonsgrunnlaget settes. `register`, `update`, `retire` og `seed` skriver ALDRI uten `--confirm <id>` (seed: `--confirm <miljø>`; uten flagget er de tørrkjøring, og et feil eller dobbelt `--confirm` gir exit 2). Fem FAKTA-kommandoer (`mark-migrated`, `mark-rotated`, `confirm-legacy-removed`, `require-rotation`, `sync-rotation`) registrerer derimot en revidert fakta UTEN `--confirm`: de beskriver noe du allerede har gjort eller en kalendermåling, og krever ikke en ekstra bekreftelse (en feil rettes med en ny, revidert registrering, ikke ved å angre). `--reviewer` er en ATTESTASJON fra den som kjører kommandoen, ikke en uavhengig bekreftet godkjenning (en godkjent reviewer-liste i miljøet er et forslag, §13). Alt revideres med eier (`JARVIS_OWNER_PERSON_ID`), kilde `platform_cli`, `task_id` = `platform_cli:<kommando>` og en egen `session_id` per kjøring.

| Kommando | Hva |
|---|---|
| `status` | bryter, tilkoblet rolle, tellinger per status, stale-funn, hvelvet konfigurert eller ikke (ingen nettverkskall) |
| `verify-vault` | innlogging + listing av rotmappen mot platform-vault; lest ingen verdi |
| `reconcile` | register mot hvelv: mangler (drift), flyttet men ubekreftet, ukjent (hvelvet nede), skygge-hemmeligheter, ufullstendig oversikt (`--json`) |
| `seed` | `--environment <miljø>` (påkrevd, ingen standard); tørrkjøring; `--confirm <miljø>` registrerer; konflikter overskrives aldri |
| `list`, `show`, `audit` | kun metadata (`--json`, filtre `--environment/--status/--category`) |
| `stale` | forfalt rotasjon, ubrukt, gammel kopi gjenstår, flytting venter (`migration_pending`, §7); `--json` = `platform-stale-report/v1` |
| `ev17` | `platform-ev17-states/v1`: levende oppføringer som EV-17-`CredentialState` (§7) |
| `sync-rotation` | kalenderen: aktive oppføringer som har nådd fristen blir `rotation_due` (ingenting roteres) |
| `register`, `update` | metadata; tørrkjøring uten `--confirm <id>`; verdi-lignende tekst avvises med kode `value_like` uten å gjengi teksten; `update` kan ikke flytte lagring eller vault-referanse for en LEVENDE oppføring (`live_entry_location_fixed`), ikke senke risikoklassen eller forlenge/fjerne kalenderfristen (`live_entry_weakening`): avvikle og registrer på nytt, eller bruk `mark-migrated` |
| `mark-migrated` | `not_migrated` -> `active`; vault: verdien må finnes i hvelvet; host_env/offline_escrow: `--owner-confirmed`; `--rotated-at` (ISO, aldri fremtid, og ikke før en ubesvart påkrevd rotasjonshendelse: `rotated_at_before_event`) |
| `confirm-legacy-removed` | du har fjernet den gamle kopien (`legacy_ref`) |
| `mark-rotated` | ny rotasjon utført; `special` krever `--procedure-tested`; `--reviewer <person-id>` (obligatorisk kun for break_glass `two_person`, ellers valgfri men må være en annen person, sammenlignet på id uavhengig av kind; attestasjon); `--rotated-at` kan ikke ligge før siste påkrevde hendelse |
| `require-rotation` | `--reason` lekkasje/kompromittering/hendelse/eierskifte ... (aldri `max_age`: det er kalenderen); på en `not_migrated` oppføring står statusen igjen, men svaret sier at rotasjon er PÅKREVD (rotér nå og kjør `mark-migrated`) og funnet vises som `migration_pending` |
| `retire` | irreversibelt; tørrkjøring uten `--confirm <id>`; sletter aldri en verdi; samme id kan aldri gjenbrukes (`entry_retired`), men en NY oppføring kan bruke den frigjorte vault-referansen |

Exit-koder: `0` ok, `2` feil bruk, `3` avvist av registeret (validering/konflikt/ugyldig tilstand), `4` database/hvelv utilgjengelig, `5` DORMANT eller feilkonfigurert (bryter av / manglende nøkler; meldingen lister kun FASTE KODER som `JARVIS_PLATFORM_DB_USER:missing`, aldri verdier).

## 7. Rotasjon, stale og kontrakten mot EV-17

**Risikoklasser (HF3 §5.4, D-MC-36):** A 365 d (roter også ved lekkasje/eierskifte), B 180 d (offboarding/tilgangsendring), C 90 d, D 30 d (umiddelbart ved hendelse/eierskifte/mistanke om kompromittering). `special` (root/master/recovery) har ALDRI kalenderrotasjon (CHECK i databasen): provider-/runbook-spesifikk. Lekkasje, kompromittering, eksplisitt eierbeslutning og leverandørvarsel krever rotasjon for ALLE klasser. Effektiv frist = minste av policytabellen, planens tak og en eventuell override (strengeste regel; aldri lemping). Kun `rotation_policy = max_age` har kalenderfrist; `event_driven`/`provider_specific`/`runbook_only` styres av hendelser. **Fail-closed datoer (fiks 1):** en ugyldig eller fremtidig `last_rotated_at` (utover 5 minutters klokkeskjevhet), en ukjent risikoklasse og pg `infinity` vurderes som forfalt (`baseline_missing`), aldri som nylig rotert og aldri med en `TypeError`; et ugyldig `now` gir `RangeError`. En rotasjon for en hendelse (`mark-rotated`, `mark-migrated`) må være datert på eller etter siste påkrevde hendelse: et baklengs-datert grunnlag nuller ikke en lekkasje- eller kompromitteringshendelse.

**Attestert prosedyre og to-person-review (HF3 §5.4, med forbehold):** `special` krever en attestert testet prosedyre ved `mark-rotated` (`--procedure-tested`, revidert som `tested_procedure`). To-person-review er obligatorisk KUN for break_glass `two_person` (to revisjonsrader for samme versjon); en enkelt eier kan ellers ikke tvinges til en annen person som ikke finnes. En valgfri reviewer må være en annen person, sammenlignet på id uavhengig av `kind` (`system:eier` og `person:eier` er samme identitet). Reviewer er en ATTESTASJON fra den som kjører kommandoen, ikke en uavhengig bekreftet godkjenning (§13).

**Stale-funn:** `rotation_overdue`, `unused` (aktiv, ikke brukt på mer enn 180 d; `special` og backup unntatt), `legacy_copy_remaining` (vault-oppføring uten bekreftet fjernet gammel kopi etter 30 d) og `migration_pending` (fiks 1: en `not_migrated` oppføring eldre enn 30 d fra opprettelse, eller med en ubesvart påkrevd rotasjonshendelse; en oppføring som ikke er flyttet er ikke lenger usynlig for rotasjonslogikken). Alvor: D/special og lekkasje/kompromittering/hendelse = høy, A lav, ellers middels (`migration_pending` uten hendelse: middels for D/special, ellers lav; med ubesvart påkrevd hendelse: høy). Dager for en hendelse måles fra siste `rotation_required`-revisjonsrad, ikke fra `updated_at` (bruk av hemmeligheten bumper den).

### Kontraktsnote for EV-17-koblingen (DEFERRED: WP-OPS2a rører `apps/api/src/evolution-source.ts`)

Funksjonene er rene og ferdige; selve koblingen er bevisst ikke gjort (en test låser at `evolution-source.ts` ikke er halvveis koblet). Den som kobler den MÅ følge dette:

1. **Produsent:** kun en plattformprosess (CLI-en `ev17`/`stale --json` nå, et MC9-sveip senere) - ALDRI api. Filene er `platform-ev17-states/v1` (`{ schema, generated_at, states: CredentialState[] }`) og `platform-stale-report/v1` (kun id/klasse/kategori/miljø/funntype/alvor/dager + tellinger; funntypen er en av `rotation_overdue`, `unused`, `legacy_copy_remaining` og `migration_pending`, den siste er ny i fiks 1 og konsumenten må akseptere den). Ingen pekere, navn, formål, tjenester eller legacy-navn.
2. **Leveranse:** som en SKRIVEBESKYTTET fil i en katalog mounted `:ro` inn i api (samme mønster som backup-statusfilen: `JARVIS_BACKUP_STATUS_FILE`, `infra/backup/docker-compose.backup-status.yml`). Aldri databasetilgang for `jarvis_app` (den har ingen, og skal ikke få det). Foreslått navn på variabelen: `JARVIS_PLATFORM_EV17_FILE` (IKKE opprettet i denne pakken; må inn i `SERVICE_ENV.api`, `.env.example` og compose-generatoren).
3. **Konsument:** `credentialsSection(ctx)` i `apps/api/src/evolution-source.ts` bygger i dag `states` fra `ctx.deps.connectors()`. Koblingen er en ny dep `platformCredentials()` som leser og VALIDERER filen (riktig `schema`, `ref` = `platform_secret_id`-mønster, ISO-utløp, øvre grense på antall) og legger `Ev17CredentialState`-ene til `states` FØR `assessCredential`. En manglende, ulesbar eller gammel fil (`generated_at` eldre enn 36 timer) er UKJENT (eget funn), aldri «ok».
4. **Semantikk (testet mot den ekte `assessCredential`):** `ref` = `platform_secret_id`; `expires_at` = rotasjonsfristen, eller `now - 1 ms` når en hendelse krever rotasjon nå (da vises den som utløpt selv om kalenderfristen ligger frem); `kind: root` uten utløp for `special`; ingen utløp for `event_driven`/`provider_specific`/`runbook_only`; `retired` er IKKE med, og `not_migrated` er med KUN (som utløpt) når en påkrevd rotasjonshendelse er notert og ikke besvart (fiks 1); ellers vises en uflyttet oppføring som `migration_pending` i stale-rapporten. EV-17 utfører ingenting (`observe`): rotasjon er eierens handling.
5. **Tester som må forbli grønne:** `mc5a-platform-ev17-contract.test.ts` (typekompatibilitet + atferd) og vakten som sier at koblingen ikke er halvveis; når koblingen gjøres, byttes den siste testen mot en ekte kobling-test.

## 8. Infisical: kapabilitetsmatrise og hva som er `unverified`

**Verifisering:** `infisical.com` er IKKE nåbar fra byggemaskinen (direkte henting feilet), så jeg har kun lest SØKESAMMENDRAG av offisiell dokumentasjon (`VERIFIED_OFFICIAL_SEARCH_SNIPPET`, samme ord som repoet bruker i D-297/D-337). Kun innloggings-endepunktet er markert slik. ALT annet er `unverified` og testet bare mot den lokale fake-serveren (som er en modell av det repoet allerede antar, ikke et bevis). For primærkilde-verifisering må `infisical.com` åpnes for byggemaskinen, eller du kjører `verify-vault` og `reconcile` mot din ekte instans (§11).

Hovedpunkter fra søkesammendragene: universal auth `POST /api/v1/auth/universal-auth/login` (`clientId`, `clientSecret` -> `accessToken`, `expiresIn`); `/api/v3/secrets/raw` står som deprecated i dokumentasjonen (v4 `GET /api/v4/secrets/{navn}` finnes, men spørreparametrene er ikke bekreftet - v4 er DEFERRED); prosjekt-/miljø-/identitets-/rolle-API-ene finnes (`POST /api/v1/projects`, miljø per prosjekt, identitetsmedlemskap, egendefinerte roller med subject `secrets`, handlingene `describeSecret`/`readValue` og betingelser på miljø/sti); Secret Rotation V2 er en betalt funksjon (typeliste og on-demand-API ikke bekreftet).

| Kapabilitet | Status | Risiko | Verifisering |
|---|---|---|---|
| Innlogging (universal auth, POST /api/v1/auth/universal-auth/login) | IMPLEMENTED | - | VERIFIED_OFFICIAL_SEARCH_SNIPPET |
| Lese verdi (GET /api/v3/secrets/raw/{navn}) | IMPLEMENTED | D | unverified |
| Inspisere metadata (nøkkel, tidsstempler) | IMPLEMENTED | A | unverified |
| Liste nøkler i en mappe (ikke-rekursivt) | IMPLEMENTED | A | unverified |
| Helsesjekk (innlogging + liste av rotmappen) | IMPLEMENTED | A | n/a |
| Skrive/oppdatere verdi (upsert: PATCH, POST ved 404) | IMPLEMENTED | D | unverified |
| Slette hemmelighet | DEFERRED | - | n/a |
| Rotasjon (konfigurasjon, utløsing, status via Secret Rotation V2) | DEFERRED | - | unverified |
| Provisjonering (prosjekter, miljøer, maskinidentiteter, medlemskap, roller) | DEFERRED | - | unverified |
| v4-endepunkter (GET /api/v4/secrets/{navn}) | DEFERRED | - | unverified |
| Hemmelighetsversjoner, snapshots og rollback | DEFERRED | - | unverified |
| Opprette/slette mapper (folders) | DEFERRED | - | unverified |
| Rekursiv oppramsing av ukjente mapper | DEFERRED | - | unverified |

(Matrisen er `INFISICAL_PLATFORM_CAPABILITIES` i kode; en test låser at denne tabellen og koden er like. «Skrive» er KUN et bibliotek: ingen CLI-kommando bruker det.) Konkrete antakelser du må vite: Infisical-miljøets slug er plattformmiljøets navn (`dev`/`staging`/`prod`/`recovery`); en secret-skjult plassholder (`secretValueHidden`/`<hidden-by-infisical>`) leveres aldri som verdi (`forbidden`); parameterne `secretPath`, «skjul verdi» (`viewSecretValue` satt til av) og `expandSecretReferences` satt til av støttes i din versjon (eldre versjoner ignorerer den siste: verdien kopieres uansett aldri videre); Infisical-image-versjonen i compose er ikke verifisert i runtime.

**Leveransesikkerhet i leseren:** verdi, token og klienthemmelighet finnes kun i minnet; hver feil er en av en lukket liste faste koder (`environment_mismatch`, `invalid_locator`, `invalid_value`, `auth_failed`, `forbidden`, `unreachable`, `http_error`, `invalid_response`), aldri leverandørens tekst; ingenting logges; ingen redirect følges; en mutasjon gjentas aldri på 5xx; en lokator for et annet miljø enn instansens avvises FØR noe nettverkskall (ikke engang innlogging). Konfigurasjonen avvises hvis prosjekt-id eller klient-id er den samme som tenant-hvelvets (`migrate` har begge identifikatorene, §4; klienthemmeligheten er ikke der, og samme klient-id er samme identitet, så hemmelighetssammenligningen er bare et ekstra nett der begge skulle stå i samme miljø). **Herding (fiks 1):** et svar for et annet miljø, prosjekt eller en annen mappe enn forespurt avvises (`invalid_response`; i en liste telles raden som `skipped`, og manglende felt er ikke et avvik fordi svarformen er `unverified`); `read` ber leverandøren ikke utvide hemmelighetsreferanser (`expandSecretReferences` satt til av); klartekst-http godtas kun til loopback (`localhost`, `127.x.x.x`) og enkelt-ords docker-navn som `http://infisical:8080`, alt annet krever https (`INFISICAL_PLATFORM_URL:insecure_http`; kontrollen ligger i plattformleseren, den delte URL-normaliseringen er uendret); klienthemmelighet og token er ES-private felt, og `JSON.stringify`/`util.inspect` av leseren gir kun navn, miljø og helse.

## 9. Seed-listen (20 oppføringer, alle `not_migrated`) og isolasjonsgjelden

Listen er avledet fra repoets egne kilder og voktet av drift-tester: hvert hemmelig navn i `NEVER_IN_RUNTIME` og hver infra-verktøy-credential er enten med her eller en navngitt, begrunnet utelatelse (`SEED_EXCLUSIONS`). «Gammel kopi i miljø» er isolasjonsgjelden: hvilke tenant-runtime-tjenester som FORTSATT får den gamle miljøvariabelen til infra-verktøyene flyttes (MC9). Målt mot manifestet av en test.

| Slug (`<miljø>.<slug>`) | Kategori | Klasse | Lagring | Rotasjon | Gammel kopi i miljø |
|---|---|---|---|---|---|
| `cloudflare-api-token` | dns | D | platform_vault | max_age | api |
| `docker-host-access` | host | D | host_env | event_driven | api |
| `gce-refresh-token` | host | D | platform_vault | provider_specific | api |
| `github-token` | deploy | D | platform_vault | max_age | api og worker |
| `github-app-private-key` | deploy | D | platform_vault | provider_specific | ingen |
| `postgres-ops-url` | db | D | platform_vault | max_age | api |
| `vercel-token` | deploy | C | platform_vault | max_age | api |
| `infisical-encryption-key` | identity | special | host_env | runbook_only | ingen |
| `infisical-auth-secret` | identity | special | host_env | runbook_only | ingen |
| `infisical-db-password` | db | B | host_env | max_age | ingen |
| `infisical-smtp-password` | monitoring | B | host_env | max_age | ingen |
| `langfuse-db-password` | db | B | host_env | max_age | ingen |
| `langfuse-nextauth-secret` | identity | B | host_env | max_age | ingen |
| `langfuse-salt` | identity | special | host_env | runbook_only | ingen |
| `langfuse-init-user-password` | identity | C | host_env | event_driven | ingen |
| `langfuse-init-secret-key` | monitoring | C | host_env | event_driven | ingen |
| `postgres-superuser-password` | db | special | host_env | runbook_only | ingen |
| `db-admin-password` | db | D | host_env | max_age | ingen |
| `infisical-platform-client-secret` | identity | D | host_env | max_age | ingen |
| `platform-db-password` | db | C | host_env | max_age | ingen |

**Kalenderfrist er et designvalg (A-L8, fiks 1, Q2):** fem klasse A-D-oppføringer har bevisst INGEN kalenderfrist fordi credentialen ikke kan roteres på en kalender: tre i klasse D (`docker-host-access` er hendelsesstyrt; `gce-refresh-token` og `github-app-private-key` styres av leverandøren) og to i klasse C (`langfuse-init-user-password` og `langfuse-init-secret-key`, hendelsesstyrte engangsverdier). Databasen krever en kalenderpolicy bare for `max_age` og forbyr den for `special`; `list` og `show` skriver eksplisitt ingen kalenderfrist, og seed-testen låser at nøyaktig disse fem er unntakene. At en klasse A-D-oppføring har en 365/180/90/30-dagers frist er altså IKKE et krav; vil du ha det som krav, er det en egen beslutning (§13).

**Bevisste utelatelser:** `INFISICAL_CLIENT_SECRET` (tenant-hvelvets maskinidentitet som api/worker leser, tenant-planet/MC5b; Infisical-verktøyet får plattformidentiteten når det flyttes i MC9) og `LANGFUSE_SECRET_KEY` (sporingsnøkkelen api/worker skriver spor med; plattformens egen lesenøkkel opprettes separat ved flytting) er `tenant_plane`-utelatelser; ikke-hemmelige navn (adresser, brukernavn, id-er) i `NEVER_IN_RUNTIME` er `non_secret`.
**Gap (ærlig):** HF3 §5.2 nevner kategorien backup/kryptering (backup-krypteringsnøkler, recovery-nøkler), men repoet kjenner INGEN slik credential (backup i `infra/backup` er ikke kryptert i dag). Kategorien finnes i skjemaet; eieren registrerer slike oppføringer selv med `register` (klasse `special`, lagring `offline_escrow`) når de finnes.

## 10. Rollback og fjerning

- **Slå av:** fjern `JARVIS_PLATFORM_VAULT` (eller sett `off`) og restart api, worker og migrate. Da gjør ingenting av dette noe; tabellene og rollen blir stående (ingen runtime-kode leser dem, og ingen eldre kode kjenner dem).
- **Tilbakerulling av koden:** trygt uten å røre databasen (expand/contract; kun nye tabeller og en ny rolle; migratoren har ingen ned-migrasjoner).
- **Full fjerning** (hvis du noen gang vil): en administrator dropper de tre tabellene og rollen manuelt når de er tomme; det er IKKE en migrasjon i denne pakken.
- **Angre et seed:** `retire <id> --reason no_longer_needed --confirm <id>` per oppføring (irreversibelt; samme id kan aldri gjenbrukes og gir `entry_retired`; registrer en NY oppføring med ny id for å gjeninnføre, den kan bruke samme vault-referanse fordi den unike indeksen kun gjelder levende oppføringer; seed melder en avviklet oppføring som `retired`, aldri som uendret, og gjenoppretter den aldri). Seed sletter eller overskriver aldri noe.
- **Verdier:** CLI-en sletter aldri en verdi. Å fjerne en flyttet verdi fra Infisical eller en gammel kopi fra `.env` er din handling.

## 11. NOT VERIFIED, BLOCKED_EXTERNAL og DEFERRED (samlet)

**NOT VERIFIED (ikke kjørt mot ekte miljø):** alt mot en ekte Infisical-instans (alle endepunkter unntatt innlogging er antakelser); `ops/nas/platform-secrets.sh` mot den ekte NAS-en (testet med en falsk `docker`); `migrate` med bryteren på mot NAS-databasen; oppstartsvakten i de ekte api/worker-containerne (testet mot embedded Postgres med runtime-rollen satt opp som i drift). Slik verifiserer du, i rekkefølge, etter S1-S6: `status` (rollen er plattformrolle), `verify-vault` (identitet, prosjekt, miljø, listerett), `reconcile` (ingen drift), og start api/worker med bryteren på og se at de starter (vakten er grønn).
**BLOCKED_EXTERNAL (eierens handling):** S1-S4 og S7-S8 (opprette prosjekt, identitet, flytte og rotere ekte verdier), S9 (fjerne gamle kopier, etter MC9).
**DEFERRED:** flytting av infra-verktøyene til Platform Plane og fjerning av deres credentials fra api-miljøet (MC9); EV-17-koblingen i `evolution-source.ts` (§7); sletting/rotasjonsautomatikk/provisjonering/v4/mappeoppretting mot Infisical (§8); en egen compose-tjeneste for plattform-CLI-en; backup/kryptering-oppføringer (§9 gap).

**INFO fra de uavhengige reviewene (fiks-runde 1; ingen kode i denne pakken utover det som står i §2-§8):**

- **Samme skyggemønster i eldre triggere (A-I1):** minst seks trigger-funksjoner utenfor MC5a leser tabeller uten skjemakvalifisering og fast `search_path` (reviewer A nevner migrasjonene 075, 096/097 og 149 og bekreftet et tilfelle i 075-ledgeren som runtime-rollen). Lead tar dem i en egen herdings-PR; de er IKKE rørt her. MC5a-triggerne (172/173) har fast `search_path` og skjemakvalifiserte navn.
- **Ingen RLS som ekstra lag (A-I2):** PLATFORM-tabellene har kun privilegier som isolasjon (som de sju eksisterende PLATFORM-tabellene); en feil-GRANT eksponerer alt til linten eller vakten oppdager det. RLS som et ekstra lag er et D-forslag (§13).
- **Katalog- og statistikklekkasje (A-I3):** tenant-runtime kan, som enhver rolle, lese systemkatalogen: tabell- og kolonnenavn, ACL-er og tabellstatistikk som radantall og størrelse, men aldri radinnhold. At tabellene finnes og hvordan de ser ut er ikke skjult.
- **Stille hopp over (A-I4):** `mc5a-platform-db-isolation.test.ts` bruker `describe.skipIf(!hasPsql)` (samme mønster som remediation-2): uten `psql` hoppes isolasjonsbeviset over uten feil. CI må ha `psql`; å la hoppet feile i CI er et D-forslag.
- **Fremtidig `last_rotated_at` via direkte SQL (A-I5):** databasen kan ikke sjekke mot klokken, tjenestelaget avviser den, og vurderingen behandler en fremtidig dato som ugyldig grunnlag (§7).
- **Fakta-kommandoer uten `--confirm`:** byggerrapportens formulering om at alle mutasjoner er tørrkjøring uten `--confirm` var for bred; riktig er at `register`, `update`, `retire` og `seed` aldri skriver uten, mens de fem fakta-kommandoene (§6) skriver revidert metadata uten. Hjelpeteksten og §6 sier det nå eksplisitt.
- **`PlatformVault.resolve` autoriserer på en selvoppgitt tjenesteetikett:** den virkelige grensen er hvilken prosess som har plattform-pool og nøkler (kun `migrate`), ikke etiketten; en bruk revideres med den oppgitte etiketten, som må være i det lukkede vokabularet. Fasaden er ikke koblet til noen kjørende tjeneste.
- **`RLS_EXEMPT` +3:** listen i `remediation-2-schema-invariants.test.ts` fikk tre nye rader (de tre plattformtabellene), slik PLATFORM-klassifiseringen forutsetter (D-forslag 1, §13).

## 12. Begrensninger (ærlige forbehold)

1. **Verdi-fri validering har begrenset kapasitet: forsvar i lag, ikke et bevis (fiks 1).** Kolonnene er lukkede mengder eller smale identifikatormønstre med lengde-, segment- og radgrenser (ingen sammenhengende rad på 25 tegn eller mer i id-lignende felt), og kodelaget skanner med den felles skanneren og en formsjekk; et kort, tilfeldig ord (under radgrensen) eller en passfrase av korte ord kan teoretisk passere de frie etikettene (formål opptil 160 tegn, navn opptil 80) og navnekolonnene (`vault_key` og `legacy_ref` opptil 64). Derfor er `secret_ref` en PEKER og ingen kodevei skriver, leser eller logger en verdi; påstanden er begrenset kapasitet, ikke at en rolle med direkte SQL-tilgang umulig kan lagre noe.
2. **Oppstartsvakten beviser tilstanden ved oppstart**, ikke at en administrator senere ikke gir et grant; MC8a-linten (`pnpm check:schema-classes`, også mot en restore) og et kjørende `reconcile`/`status` er den løpende kontrollen.
3. **Tidsavbrudd:** leseren bruker den felles klientens grense (45 s per kall; GET gjentas inntil 3 ganger på 429/5xx); et hengt hvelv kan derfor holde en CLI-kommando i noen titalls sekunder.
4. **Bruksregistrering coalesces** (samme hemmelighet og tjeneste innen 1 time gir én rad) og kan ikke omgås: kan bruken ikke registreres, forkastes verdien (`resolve` er fail-closed uten spor). Fasaden `PlatformVault` er ikke koblet til noen kjørende tjeneste ennå (MC9), og `resolve` autoriserer på en selvoppgitt tjenesteetikett (§11).
5. **Orphan-sjekken** dekker kun registrerte mapper og roten; rekursiv oppramsing av ukjente mapper er DEFERRED. Ugyldige navn og avkortede lister telles (`inventory_skipped`), aldri stille «ingen».
6. **`legacy_runtime_exposure`** er en måling mot manifestet, ikke en garanti for at en verdi ikke ligger andre steder.
7. **Revisjonens innhold er ikke bundet (fiks 1):** revisjonskravet er eksistens-, versjons-, hendelsestype- og transaksjonsbundet (§2); en forfalsket eller baklengs-datert rad aksepteres av platform-rollen, og det finnes ingen hash-kjede.
8. **SAVEPOINT:** en revisjonsrad satt inn bak et SAVEPOINT avvises av triggeren; tjenestelaget bruker ikke SAVEPOINT rundt den.
9. **Levende oppføringer er låst (fiks 1):** `update` kan ikke flytte en levende oppføring eller svekke den (`live_entry_location_fixed`, `live_entry_weakening`); en aktiv `platform_vault`-oppføring krever `vault_verified`-bevis ved registrering (`vault_verification_required`); en avviklet id kan aldri gjenbrukes (`entry_retired`). Å flytte eller lempe er avvikling og ny registrering.
10. **Reviewer er en attestasjon**, ikke en uavhengig bekreftet godkjenning (§6, §7), og aktør-id-er i en append-only revisjon kan ikke slettes (se spørsmålene i §13).

## 13. Forslag til beslutninger og spørsmål (føres av lead/arkitekt)

**D-forslag:** (1) plattformens hemmeligheter har en EGEN DB-rolle `jarvis_platform` (NOLOGIN gruppe + LOGIN-medlem fra miljøet som aldri gis til api/worker) og tre PLATFORM-tabeller uten RLS; (2) registeret har begrenset kapasitet for verdier (lukkede mønstre, radtak og skanner: forsvar i lag, ikke bevis), og revisjon er en databasevakt mot glemt revisjon (eksistens-, versjons- og transaksjonsbundet, ikke innholdsbundet); (3) risikoklasse-intervallene A/B/C/D = 365/180/90/30 d ligger i en konfigurerbar tabell med strukturelt tak; `special` har aldri kalenderrotasjon; (4) to-person-review kun der det er mulig (break_glass `two_person`), `special` krever attestert testet prosedyre; (5) Infisical-verifikasjonsutfall: kun innlogging bekreftet via søkesammendrag, resten `unverified` til en ekte instans er kjørt; (6) tjenestevokabularet for plattformhemmeligheter er lukket (`platform-plane`, `migrate`, `deploy-pipeline`, `infisical`, `postgres`, `langfuse`) og utvides kun med en ny migrasjon; (7) separasjonsvakten mot tenant-hvelvet krever tenant-hvelvets prosjekt- og klient-ID i `migrate` (aldri klienthemmeligheten); (8) kalenderfrist er valgfri for klasse A-D (fem oppføringer, §9) og låst i seed-testen; (9) RLS som ekstra lag på PLATFORM-tabellene, og at `describe.skipIf(!hasPsql)` feiler i CI i stedet for å hoppe stille (A-I2, A-I4); (10) eldre trigger-funksjoner med samme skyggemønster (A-I1) herdes i en egen PR (lead).
**Q-forslag:** hva er NAS-en i miljøene (prod/staging/dev; PC-5)? skal klasse-D-tokens (f.eks. en GitHub-PAT) ha unntak fra 30 dager til GitHub App er på plass? hvordan skal EV-17 få filen (variabelnavn, katalog, MC9-sveip)? når migreres fra v3 raw til v4? skal backup/kryptering få en egen oppføring når backup krypteres? hvilke person-id-formater skal aktørfeltene godta (UUID med bindestreker og korte id-er godtas; ULID og kompakt hex på 25 tegn eller mer avvises av radtaket)? skal `--reviewer` valideres mot en godkjent reviewer-liste i miljøet? hvordan skal sletting av persondata (aktør-id) håndteres i en append-only revisjon? skal plattform-CLI-en få en egen compose-tjeneste i stedet for `migrate`?
