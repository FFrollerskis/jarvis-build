# WP-MC2: org-skjema (expand), medlemskap v2 og org-livssyklus (HF3 MC-2)

**Status (2026-12-02): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES - IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.** Fiks-runde 1 (uavhengig review A og B) er innarbeidet (se under tabellen i §1).
Branch `claude/wp-mc2-org-schema` (flettet forover med `origin/main` flere ganger; gjeldende base står i `git log`). Migrasjon **160** (skjema) og **161** (bakfylling); øvrige 162-169 er ubrukt. Alt med bivirkninger er `DORMANT` bak flagget `JARVIS_MC_MEMBERSHIP_V2`
(eksakt `true`); **flagg AV = main** (bevist av differensialtester som låser de eksakte SQL-setningene). `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen leverandør, ingen connector, ingen ny pakke (D-64 uberørt).
Beslutninger: org ≡ tenant (D-21/PC-3) og lead-beslutningene D-497; forslag til nye D-/Q-/ledger-oppføringer står i sluttrapporten (denne grenen rører ikke de delte dokumentene).
Statusord: LUKKET HER / PARTIAL / DEFERRED / NOT VERIFIED.

## 1. Oversikt

| Krav | Status | Kode | Test |
|---|---|---|---|
| K1 skjema (expand): organisasjonsprofil 1:1, medlemskap v2, livssyklushistorikk, forretningsenheter | LUKKET HER | `modules/core/src/db/migrations/160_org_profile_membership_v2.sql` | `wpmc2-migration`, `wpmc2-schema` (core) |
| K2 MC8a-klassifisering + lint grønn | LUKKET HER (to nye tabeller annotert `ORG_OWNED`; baseline KRYMPET 29 -> 27) | annotasjon i 160, `schema-classes.baseline.json` | `mc8a-*` (core), `pnpm check:schema-classes` (statisk + full) |
| K3 RLS FORCE + policyer + WITH CHECK, minste privilegium | LUKKET HER | 160 | `wpmc2-schema` D (runtime-rollens eksakte rettigheter), MC8a A/B-matrisen |
| K4 idempotent bakfylling | LUKKET HER | `161_org_profile_backfill.sql`, `modules/core/src/services/org-profile.ts` | `wpmc2-migration` B, `wpmc2-org-profile` |
| K5 `checkAuthorizationOn` bak flagget + differensialtest | LUKKET HER | `modules/core/src/services/identity-service.ts` | `wpmc2-identity-v2` |
| K6 provisjonering med eksplisitt eier + vakt mot ekstern tenant i `owner_tenants` | LUKKET HER | `business-tenant-provisioning.ts`, `apps/api/src/server.ts`, `provision-business-tenant-{cli,main}.ts`, `apps/api/src/mc-membership.ts`, `ops/nas/provision-business-tenant.sh` | `wpmc2-provisioning`, `wpmc2-provision-route-cli`, `wpmc2-startup-wiring`, `wpmc2-provision-flags` (ops) |
| K7 livssyklus-tilstandsmaskin + skriveport | LUKKET HER (INGEN sletteutførelse) | `packages/contracts/src/organization.ts`, `org-lifecycle.ts`, `modules/tool-gateway/src/gateway.ts` | `organization` (contracts), `wpmc2-org-lifecycle`, `wpmc2-org-write-gate` |
| K8 medlemskapstjeneste (status, roller, grenser, vindu, siste-eier-vern) | LUKKET HER | `membership-service.ts` | `wpmc2-membership-service` |
| K9 erasure (`d395`) og `PROCESSING_INVENTORY` | LUKKET HER (ærlig: erasure dekker IKKE historikken, se §13) | `d395-erasure-coverage.test.ts`, `docs/security/PROCESSING_INVENTORY.md` | `d395`, `d420` |
| K10 eier-CLI + NAS-skript | LUKKET HER | `apps/api/src/org-admin-{cli,main}.ts`, `ops/nas/org-admin.sh` | `wpmc2-org-admin-cli`, `wpmc2-org-admin` (ops) |
| K11 backup/restore av modellen | LUKKET HER (to feil i restoren funnet og rettet, §11) | `modules/watchdog/src/backup.ts` | `wpmc2-backup-restore` |
| K12 mutanter (minst 40) | se §12 | - | `mutanter` (§12) |
| K13 runbook (dette dokumentet) | LUKKET HER | `docs/runbooks/WPMC2_ORG_SCHEMA.md` | `wpmc2-runbook` (core) |

**Fiks-runde 1 (uavhengig review A og B, 2026-12-02).** Klasse D-godkjenneren og enhetsregistreringen følger medlemskap v2 (delt SQL-fragment, kun flagg PÅ, §3); skriveporten er presisert og utvidet til `/tasks/submit` og tenant-katalogen
(business-sveipene, §4); INSERT-vaktene, karensen og `lifecycle_changed_at` er håndhevet i databasen (§4 og §11); C1-kontrolltegn, K7e i servicens standardsti og kontrollspørring 3 i §8 er rettet; fire testhull er lukket (`wpmc2-fix1-*`).
Det livssyklusen fortsatt IKKE stenger (webhooks, chat-/minnepersistens, referanselesere) står eksplisitt i §4 og §13 som DEFERRED, ikke stille. Flagg AV er fortsatt main (ordrett SQL i differensialtestene).

## 2. Modellen: organisasjon = tenant

I Jarvis er en organisasjon en **tenant** (D-21/PC-3). Det er derfor INGEN ny `org_id`-kolonne på de rundt 180 tabellene; i stedet:

- **`organizations`** (fantes fra før, ubrukt i kode) er nå en **1:1-profil** mot `tenants` (`UNIQUE (tenant_id)`): juridisk identitet (`legal_name`, `registration_id` - krever `jurisdiction` -, `jurisdiction` som to store bokstaver),
  `ownership_relation` (`owner_controlled` | `external`), `lifecycle_state`, `lifecycle_changed_at`, `owner_person_id` og `security_tier` (nullable; ingen verdier er definert ennå). Eieren er alltid MEDLEM: sammensatt FK
  `(owner_person_id, tenant_id)` mot `person_tenants`. `owner_person_id` er `NULL` når eieren er uavklart (bakfyllingen gjetter aldri).
- **`person_tenants`** er utvidet til **medlemskap v2** (ingen parallell `organization_memberships`-tabell): `status`, `status_reason`, `status_changed_at`, `org_roles text[]`, `limits jsonb`, `valid_from`, `valid_to` og
  `membership_epoch`. Den eldre fritekst-kolonnen `role` er urørt (eldre kode og tester skriver `member`/`delegate`/`owner` som før).
- **`org_lifecycle_events`** (NY, `ORG_OWNED`): varig, append-only historikk over livssyklus-overganger (fra/til, aktør, årsak, evidensreferanse, attesterte fakta, transaksjons-id). Runtime-rollen har kun `SELECT, INSERT`.
- **`business_units`** (NY, `ORG_OWNED`): tom, DORMANT struktur (forretningsenheter) som senere pakker (MC10 finans) kan bygge på. Runtime-rollen har kun `SELECT`; ingen kode skriver til den. `budgets` er `DEFERRED` til MC10.
- Backfill (§8) gir én profil per eksisterende `kind = 'business'`-tenant. Eierens egne personlige tenants får **ingen** juridisk organisasjon (en personlig tenant er ikke et selskap, HF3 §2) og behandles som «ikke org-styrt».

**Eierskapsrelasjon.** `owner_controlled` = en juridisk enhet eieren selv kontrollerer; `external` = en uavhengig juridisk enhet der eieren IKKE er suveren og som aldri kan stå i `owner_tenants`.
Relasjonen **utledes** av hvem som er tenantens eier (annen person enn den som oppretter = `external`) og er **uforanderlig** i databasen (trigger) med mindre en admin-sesjon bevisst setter `jarvis.org_relation_change = 'on'` i samme
transaksjon; hver endring revideres uansett kodevei (`org.relation_changed`). Eierskapsoverdragelse er en bevisst runbook-handling (HF3 §13.6), ikke en rute.

## 3. Medlemskap v2

- **Status** (`invited`, `active`, `suspended`, `revoked`): lovlige overganger `invited>active`, `invited>revoked`, `active>suspended`, `active>revoked`, `suspended>active`, `suspended>revoked`, `revoked>invited`. `revoked`
  beholder raden (historikk, FK-er og epoke) og er uforanderlig; en person som kommer tilbake inviteres på nytt. Databasen håndhever parene (trigger) og tjenesten gjør det samme før den skriver.
- **Roller** (`org_roles`, lukket vokabular i en CHECK): `owner`, `viewer_auditor`, `system` er **Day-1 aktive**; `admin`, `finance`, `marketing`, `developer`, `support`, `operator` er modellert men **ikke aktiverbare** (ingen
  atferd). INGEN rolle har atferd i MC-2: autoritetsreglene (hva en rolle får lov til) er WP-MC7. Effektiv rolle: typede roller vinner; er listen tom gjelder kun den eldre `role = 'owner'` som `[owner]`.
- **Grenser** (`limits`): `approval_limit_minor` (heltall, minste valutaenhet) og `approval_currency` (tre store bokstaver) kommer alltid sammen. **Modellert, IKKE håndhevet** (godkjenningsgrensene bruker MC7/MC10).
- **Gyldighetsvindu**: `valid_from <= nå < valid_to` (`valid_to` er eksklusiv; `NULL` = ubegrenset), regnet på databasens tid.
- **`membership_epoch`**: server-eid teller som databasevakten øker med 1 ved HVER reell endring av status, roller, grenser eller vindu (og aldri ellers). Kan aldri skrives direkte (avvises). Brukes senere til umiddelbar
  grant-invalidering (HF3/HF4); i MC-2 leses den kun.
- **Siste-eier-vernet** (`MembershipService`): en endring som ville fjernet den siste BRUKBARE eieren (aktiv, innenfor vinduet, med eierrolle) avvises (`last_active_owner`) og rulles tilbake; radene låses i fast rekkefølge.
- **Alle lesere som avgjør tilgang følger v2 (flagg PÅ; fiks-runde 1):** `IdentityService.checkAuthorizationOn`, klasse D-godkjenneren (`PgDeviceRegistry.approverFor`) og enhetsregistreringen (`DeviceEnrollmentService`: personen må ha et brukbart
  medlemskap for å registrere eller rotere en enhet). De to siste bruker det DELTE SQL-fragmentet `USABLE_MEMBERSHIP_SQL` (`modules/core/src/services/identity-service.ts`: aktiv status, vindu mot `now()`, ingen organisasjon i `archived`,
  `delete_pending` eller `deleted`); en differensialtest kjører fragmentet og identitetssjekken mot hele matrisen status x vindu x livssyklus. Et suspendert, tilbakekalt eller utløpt eier-medlem er derfor IKKE lenger en gyldig klasse D-godkjenner
  (`unknown_device`), og eieren av en arkivert organisasjon kan ikke registrere enheter. En `suspended`/`offboarding` organisasjon beholder sesjoner og godkjennere (samme grense som identitetssjekken; skrivende verktøykall stoppes av
  skriveporten). Med flagget AV kjører begge ordrett main-SQL. De øvrige «finnes personen?»-leserne er referansekontroller og er ikke endret (DEFERRED, §13).

## 4. Org-livssyklus og skriveport

Tilstander og lovlige overganger (10 par; databasen og `packages/contracts/src/organization.ts` holdes i takt av en test):

| Fra | Til | Krav (attesterte fakta / evidens) |
|---|---|---|
| `active` | `suspended` | årsak |
| `active`, `suspended` | `offboarding` | `owner_confirmed` |
| `suspended` | `active` | årsak |
| `offboarding` | `suspended` | årsak |
| `offboarding` | `archived` | `connections_revoked`, `export_handled`, `retention_evaluated` |
| `archived` | `suspended` | årsak |
| `archived` | `delete_pending` | `owner_confirmed`, `legal_hold_clear`, `retention_evaluated` |
| `delete_pending` | `archived` | årsak (avbryter karensen) |
| `delete_pending` | `deleted` | `owner_confirmed`, `legal_hold_clear`, `retention_evaluated`, **karens (30 dager, beregnet av databasen - aldri attestert)** (faktum `cooling_off_elapsed`) og evidensreferanse |

Kapabiliteter: `active` = sesjoner og skriving; `suspended` og `offboarding` = sesjoner (lesing) men **ikke skriving**; `archived`, `delete_pending`, `deleted` = ingen runtime. En ukjent tilstand har ingen kapabiliteter (fail closed).
**INGEN sletteutførelse:** `deleted` er kun en registrert tilstand (med evidensreferanse), ikke en handling. Kobling til `ErasureService` er en senere pakke.

- **Hver overgang** skriver (i samme transaksjon) tilstandsendringen, en rad i `org_lifecycle_events` (en utsatt databasevakt krever hendelsen, og den må gjelde NØYAKTIG overgangen: fra- og til-tilstand) og en audit-rad
  (`org.lifecycle_changed`; avslag `org.lifecycle_denied`). Tjenesten låser raden (`FOR UPDATE`) så to samtidige overganger vurderes etter hverandre. **Databasevakten håndhever også karensen** (`delete_pending -> deleted` krever 720 timer = 30 døgn
  siden innmeldingen i `delete_pending`, uttrykt i timer så sommertid ikke flytter grensen; en test holder tallet i takt med kontraktens `DEFAULT_ORG_COOLING_OFF_DAYS`) og nekter å endre `lifecycle_changed_at` uten tilstandsendring (karensen kan ikke
  nullstilles eller forkortes). De attesterte faktaene (`owner_confirmed`, `legal_hold_clear`, ...) er eierens PÅSTANDER, lagret på hendelsen: tjenesten krever dem, men databasen kan ikke bevise dem (DB-vakten sjekker parene, hendelsen og karensen).
- **Skriveporten** (`ToolGatewayOptions.orgWriteGate`, kun med flagget PÅ, satt i api OG worker): et verktøykall som ikke er klasse A (ren lesing) nektes `org_write_denied:<tilstand>` FØR policy og transport når organisasjonen ikke har
  skrivetilgang. Sikkerhetsbryterne (`CLASS_D_EXEMPT_ACTIONS`) og selvgjenopprettings-handlingene er unntatt (eieren må alltid kunne stoppe og gjenopprette). Porten leser LIVE (ingen cache) og feiler LUKKET
  (`org_write_gate_unavailable`) ved databasefeil. En tenant uten profil er upåvirket. Modellen får en presis forklaring (ingen «prøv igjen»). Porten koster én ekstra, kort transaksjon per skrivende verktøykall og har et iboende
  TOCTOU-vindu mellom porten og transporten: en organisasjon som suspenderes mens et kall pågår, stopper ikke akkurat det kallet.
- **Hva livssyklusen stenger (flagg PÅ) - og hva den IKKE stenger.** Skriveporten i ToolGateway gjelder KUN verktøykall (klasse B-D). I tillegg stengt: (a) sesjoner/identitet, klasse D-godkjenning og enhetsregistrering (§3); (b) `POST /tasks/submit`
  bruker SAMME port (403 `task_rejected` med årsaken; allerede innsendte oppgaver stoppes av porten når de kaller verktøy); (c) business-sveipene (åpne løkker, scoring, brief, hendelsessynk, situasjoner, samtalegraf, vekst, finans, support) leser
  tenant-katalogen `listBusinessTenantIds`, som med flagget PÅ utelater organisasjoner uten skrivetilgang (et filter med samme avgjørelse som porten, installert av `apps/api/src/mc-membership.ts`; feiler lukket; `listAllTenantIds`, som retensjons-
  og vedlikeholdssveip bruker, er uendret). **IKKE stengt (DEFERRED til MC-9, ikke stille):** webhook-rutene (`/webhooks/stripe`, `/webhooks/vipps`, `/webhooks/neonomics`, `/webhooks/wallester`, `/webhooks/product-usage`,
  `/webhooks/comms/*`; tenanten avgjøres først inne i tjenestene etter signaturen), chat- og minnepersistens for en `suspended`/`offboarding` organisasjon (sesjoner er tillatt, så samtalen lagres), og andre direkte skrivere uten om verktøykall.
  «Suspendert => skriving nektes» gjelder derfor verktøykall, nye oppgaver og sveipene - ikke alle skrivere.
- **Identitetssjekken** (`IdentityService.checkAuthorizationOn`, flagg PÅ): ett SQL-oppslag leser medlemskapets status og vindu og organisasjonens tilstand. Et avslag bruker FORTSATT grunnen `unknown_membership` (ingen ny verdi i noen
  kontrakt-enum, ingen lekkasje til klienten); hvorfor står kun i audit-radens `payload.detail` (`membership_suspended`, `membership_expired`, `org_archived`, ...).

## 5. Flagget `JARVIS_MC_MEMBERSHIP_V2`

Kun den **eksakte** verdien `true` slår det på (ingen trim, ingen store bokstaver; `TRUE`, ` true`, `1`, `on` er AV). Det leses ett sted per prosess via `membershipV2Enabled(process.env)`: `apps/api/src/mc-membership.ts` (api og worker) og
de to eier-CLI-ene. Compose videresender det til api, worker og migrate (`infra/local/service-env.mjs`, generert compose). **AV betyr:**

- ingen databaselesing ved oppstart, tre tomme objekter spredt inn i `IdentityService`/`ToolGateway`/`ApiDeps` - prosessen er identisk med main;
- `checkAuthorizationOn` kjører NØYAKTIG de tre gamle setningene (differensialtest mot ordrett SQL); provisjoneringen kjører nøyaktig main sine setninger og rapport; ruten og CLI-en avviser MC-feltene som ukjente;
- migrasjonene er likevel anvendt (kolonnene og tabellene finnes, med standarder som gjør alle eksisterende INSERT-er og rader main-lik). Eier-CLI-en kan forberede data (roller, bakfylling) også med flagget AV; endringene lagres, men håndheves ikke.

**PÅ betyr:** medlemskap og livssyklus håndheves i identitetssjekken, skriveporten er aktiv, provisjoneringen skriver profil og hendelse, og api og worker **nekter å starte** hvis en ekstern tenant står i `JARVIS_TENANT_ID`/`JARVIS_OWNER_EXTRA_TENANTS`.

## 6. Provisjonering med eksplisitt eier og ekstern organisasjon (OS10/PC-2)

Uten flagget er provisjoneringen uendret (eieren er alltid den som oppretter). Med flagget tar `POST /owner/business-tenants` og `ops/nas/provision-business-tenant.sh` valgfrie felt:
`tenant_owner` (`{ person_id, display_name? }`) og `legal` (`{ legal_name?, registration_id?, jurisdiction? }`) i ruten; `--tenant-owner`, `--tenant-owner-name`, `--legal-name`, `--registration-id`, `--jurisdiction` i CLI-en/skriptet.

- Utelatt eier = den innloggede eieren (som før; relasjon `owner_controlled`, eieren blir medlem med typet `owner`-rolle) + organisasjonsprofil og opprettelseshendelse.
- En ANNEN eier = **`external`**: kun den eksterne eieren blir medlem; plattformeieren blir **aldri** medlem og er ikke suveren der. `display_name` oppretter personen i `people` ved behov; en ukjent person uten navn gir
  `owner_person_not_found` og HELE transaksjonen rulles tilbake. Planen (preview/dry-run) viser relasjonen FØR noe skrives; en ekstern organisasjon gir en tydelig advarsel og egne eierhandlinger (ingen `JARVIS_OWNER_EXTRA_TENANTS`).
- **Vakten (PC-2):** en ekstern tenant kan aldri havne i `owner_tenants`. Ved provisjonering (hvis `ownerTenants` er kjent) avvises den FØR noe skrives (rute: `409 external_tenant_in_owner_tenants`; CLI: exit 3), og ved oppstart av api og worker
  (flagg PÅ) stopper en ekstern tenant i listen prosessen med en tydelig melding (`external_tenant_in_owner_tenants_refusing_to_start`). En databasefeil under kontrollen stopper også oppstarten (aldri tolket som «ingen eksterne»).
- Idempotent: samme forespørsel igjen endrer ingenting; en annen eier/relasjon mot en eksisterende profil gir `org_profile_mismatch` (409), en ikke-aktiv organisasjon `org_not_active` (409). En eksisterende tenant kan aldri gjøres ekstern
  ved provisjonering.
- Rute-kropp: nøklene heter `tenant_owner`/`legal` (aldri `person_id`/`owner_person_id` på toppnivå: identitet kommer aldri fra kroppen). `null` er ikke «utelatt» - det avvises.
- **Fritekst skannes (WP-SEC2 K7e) - atferdsendring KUN i MC-grenen (flagg PÅ):** navn, visningsnavn, juridisk navn og registreringsnummer er eierens fritekst som lagres (`organizations`, `people`). Ser en av dem ut som en hemmelighet
  (plattformens ene skanner, `scanForSecrets`), AVVISES forespørselen FØR noe skrives: `name_invalid` (navn), `tenant_owner_invalid` (visningsnavn) eller `legal_identity_invalid` (juridisk navn/registreringsnummer). Feilmeldingen nevner feltet,
  aldri teksten. Verdien lagres aldri delvis eller stille redigert. Gir skanneren et falskt positivt (et navn som ligner en nøkkel), oppgi en annen skrivemåte. Med flagget AV er forhåndsvisningen og skrivingene nøyaktig main sine (ingen skanning).

## 7. Utrulling AV -> PÅ (steg for steg)

Rekkefølgen er bevisst: først er alt AV og identisk med main; flagget slås på først når bakfyllingen er kontrollert.

1. **Oppdater** (som alltid, `NAS_UPDATE_HF1_HF2.md`): `git pull`, `sudo docker compose --env-file .env -f infra/local/docker-compose.yml up -d --build`. `migrate` anvender 160 og 161 (navnebasert, hull i nummerrekken er ikke et problem) og avsluttes med kode 0.
   Migrasjon 160 stopper med `organizations_not_one_to_one` hvis noen har lagt inn flere profiler per tenant - rydd da manuelt (behold én per tenant) og kjør `migrate` på nytt. Flagget er fortsatt AV: **atferden er uendret**.
2. **Kontroller bakfyllingen** (§8): `ops/nas/org-admin.sh backfill` (dry-run) skal si 0 business-tenants uten profil rett etter 161; `ops/nas/org-admin.sh status --tenant <tenant-id>` for hver business-tenant.
3. **Avklar uavklarte eiere:** en profil med `eier: uavklart` betyr at tenanten ikke har nøyaktig én aktiv `owner`. Sett typede roller og eier med `member-roles` (og vurder hvem som er eier) FØR flagget slås på.
4. **Forbered roller** for medlemmer som skal ha typede roller (`member-roles ... --roles owner` eller `viewer_auditor`); en eier uten typet rolle regnes fortsatt som eier via den eldre `role = 'owner'`.
5. **Sett `JARVIS_MC_MEMBERSHIP_V2=true`** i `.env` og start api og worker på nytt (`up -d api worker`). Forventet i loggen: `mc_membership_v2_enabled`. En ekstern tenant i `JARVIS_OWNER_EXTRA_TENANTS` stopper oppstarten - fjern den fra listen.
   Loggen kan i tillegg si `mc_membership_v2_business_tenants_without_org_profile` (tenants opprettet av eldre kode etter 161): kjør bakfyllingen (§8).
6. **Verifiser** på en TEST-tenant (ikke produksjon): suspender den (`lifecycle ... --to suspended`), bekreft at lesing virker og at skriving nektes `org_write_denied:suspended` i en chat/verktøykjøring, åpne den igjen (`--to active`).
7. **Observer**: `audit_events` med `type = 'identity.denied'` og `payload->>'detail'` viser hvorfor en sesjon ble nektet; `tool.denied` med `reason LIKE 'org_write_%'` viser nektet skriving.

**EIERHANDLING - ikke slå flagget PÅ for EKSTERNE organisasjoner i produksjon før MC-9 er levert.** Livssyklusen stenger sesjoner, klasse D-godkjenning, verktøykall (klasse B-D), `/tasks/submit` og business-sveipene, men IKKE webhook-rutene,
chat-/minnepersistens eller andre direkte skrivere (§4 og §13), og sveipene er ikke per organisasjon (delt credentials). For eier-kontrollerte organisasjoner er dette akseptabelt; for en uavhengig juridisk enhet (`external`) mangler den
per-organisasjon-isolasjonen som MC-9 leverer. Provisjoner en ekstern organisasjon kun mot en TEST-tenant til da.

## 8. Bakfylling og kontroll

`161_org_profile_backfill.sql` er ren data (ingen DDL) og **idempotent**: en kjøring nummer to og tre endrer ingenting (testet med full øyeblikksbilde-likhet). Regler: én profil per `kind = 'business'`-tenant uten profil; alle er `owner_controlled`
(før MC-2 kunne kun eieren opprette tenants); eier settes KUN når nøyaktig én aktiv `owner` finnes (to eller ingen gir uavklart; en satt eier overskrives aldri); én «historikk starter her»-hendelse per profil (en bakfylling, ikke en
rekonstruksjon). Medlemskap får `status = 'active'` og epoke 1 av kolonnestandardene, og eksisterende `owner`-rader får typet rolle `owner` (migrasjon 160). Den samme SQL-en kjøres av `ops/nas/org-admin.sh backfill --confirm backfill` for
tenants som eldre kode (flagg AV) oppretter senere.

Kontrollspørringer (read-only; `sudo docker compose --env-file .env -f infra/local/docker-compose.yml exec -T postgres sh -c 'psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-jarvis}" -c "<SQL>"'`):

```
SELECT count(*) FROM tenants t WHERE t.kind = 'business' AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.tenant_id = t.tenant_id);   -- forventet 0
SELECT tenant_id, ownership_relation, lifecycle_state, owner_person_id FROM organizations ORDER BY tenant_id;                              -- eier NULL = uavklart
SELECT o.tenant_id FROM organizations o WHERE NOT EXISTS (SELECT 1 FROM org_lifecycle_events e WHERE e.tenant_id = o.tenant_id);           -- profil uten hendelse: forventet tomt
SELECT person_id, tenant_id, status, org_roles, membership_epoch FROM person_tenants ORDER BY tenant_id, person_id;
```

## 9. Eier-CLI i drift og NAS-trinn

Alle kommandoer kjører i `migrate`-tjenesten (kun den har admin-databasetilgang; api og worker har den bevisst ikke), er **dry-run uten `--confirm`** og krever typet bekreftelse (`--confirm <tenant-id>`, for bakfylling ordet `backfill`):

```
ops/nas/org-admin.sh status --tenant tenant-<slug>
ops/nas/org-admin.sh backfill [--confirm backfill]
ops/nas/org-admin.sh lifecycle --tenant tenant-<slug> --to suspended --reason "begrunnelse" [--evidence-ref <id>] [--fact owner_confirmed]... [--confirm tenant-<slug>]
ops/nas/org-admin.sh member-status   --tenant tenant-<slug> --person <person_id> --to suspended --reason "begrunnelse" [--confirm tenant-<slug>]
ops/nas/org-admin.sh member-roles    --tenant tenant-<slug> --person <person_id> --roles owner,viewer_auditor [--confirm tenant-<slug>]
ops/nas/org-admin.sh member-limits   --tenant tenant-<slug> --person <person_id> --limit 100000:NOK|none [--confirm tenant-<slug>]
ops/nas/org-admin.sh member-validity --tenant tenant-<slug> --person <person_id> --valid-from 2027-01-01|none --valid-to none [--confirm tenant-<slug>]
ops/nas/provision-business-tenant.sh "Navn AS" [slug] [--tenant-owner <person_id> [--tenant-owner-name "Navn"]] [--legal-name "..."] [--registration-id <nr> --jurisdiction NO] [--confirm tenant-<slug>]
```

Formatfeil (id-mønster, ISO-dato, `<beløp>:<VALUTA>`, tomme rolleledd, ikke-attesterbar karens) er bruksfeil (exit 2) FØR databasen røres; regelfeil (ulovlig overgang, manglende fakta, ikke-aktivert rolle, siste eier) avgjøres av tjenestene
(exit 3, med audit-rad). Utskriften er alltid på norsk og inneholder aldri hemmeligheter. Med flagget AV sier kommandoen at endringen lagres men ikke håndheves. Karensen i `delete_pending -> deleted` kan ikke attesteres og er alltid
beregnet av databasen.

## 10. Rollback

Alt er **forover-only og expand-only** (ingen `DROP`-, `RENAME`-, `TRUNCATE`- eller `DELETE`-setninger i 160/161; en test låser det).

- **Umiddelbar tilbakerulling = flagget AV:** sett `JARVIS_MC_MEMBERSHIP_V2` til tomt/usatt (eller fjern linjen), `up -d api worker`. Ingen data endres, ingen migrasjon rulles tilbake; prosessene er tilbake til main-atferd. Eldre kode ignorerer de nye kolonnene og tabellene.
  **ADVARSEL:** med flagget AV håndheves verken medlemskapsstatus, vindu eller livssyklus. En suspendert eller under-avvikling organisasjon kan da skrive igjen, og et suspendert medlem får tilgang igjen. Vil du fortsatt stoppe en
  organisasjon mens flagget er AV, bruk de eksisterende kontrollene (frys connectorer, kill switch, tilbakekall enheter).
  **ADVARSEL 2 (vakten mot ekstern tenant forsvinner):** `apps/api/src/mc-membership.ts` returnerer FØR `assertOwnerTenantsNotExternal` når flagget er AV, så vakten mot en ekstern tenant i `JARVIS_OWNER_EXTRA_TENANTS` kjøres IKKE ved tilbakerulling. Etter en
  tilbakerulling vil dessuten en gjentatt provisjonering (main) av en eksisterende ekstern organisasjons slug gjøre plattformeieren til `owner`-medlem av den eksterne organisasjonen og skrive standard eierhandling «sett JARVIS_OWNER_EXTRA_TENANTS=...».
  **Før du slår flagget AV:** fjern ALLE eksterne tenanter fra `JARVIS_OWNER_EXTRA_TENANTS`, og provisjoner ikke mot en ekstern organisasjon mens flagget er AV. (Dette er bevisst IKKE «fikset» med en databaselesing også ved AV: flagg AV skal være byte-/atferdslikt
  main uten databasetilgang ved oppstart, og en tilbakerulling til et image uten migrasjon 160 ville ellers feile selve oppstarten.)
- **Ingen down-migrasjon:** kolonnene og tabellene blir stående (uten effekt). En senere «contract»-fase (fjerne ubrukte kolonner) er en egen, bevisst pakke - ikke en del av denne.
- **Feil data:** medlemskap og profiler rettes med eier-CLI-en (alt revideres). En feilaktig `external`/`owner_controlled` rettes kun av en bevisst admin-handling med `jarvis.org_relation_change = 'on'` (revideres).
- **Backup/restore:** Tier-1-backupen tar med `org_lifecycle_events` og `business_units` og restoren er tapsfri (rad-for-rad-likhet testet), inkludert epoker og roller.
- **Sviktet oppstart:** `mc_membership_v2_startup_failed_refusing_to_start` betyr oftest at 160/161 ikke er kjørt (`SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 5`); kjør `migrate`, eller sett flagget AV.

## 11. Sikkerhetsegenskaper (hva som er bevist)

- **Minste privilegium:** INGEN ny `UPDATE`/`DELETE`/`TRUNCATE`-grant til `jarvis_app` (kun `SELECT, INSERT` på `org_lifecycle_events`, `SELECT` på `business_units`; `organizations`/`person_tenants` uendret). Endring av medlemskap og livssyklus er en
  admin-/CLI-handling i MC-2; runtime-rollen feiler med `permission denied`. INGEN ny `SECURITY DEFINER` (DEFINER-listen, `RLS_EXEMPT` og scope-FK-baselinen er uendret og tom).
- **RLS:** begge nye tabeller har `ENABLE` + `FORCE ROW LEVEL SECURITY`, streng `tenant_id = current_setting('jarvis.tenant_id', true)` i `USING` og `WITH CHECK`, tenant-først-indeks og `tenant_id` NOT NULL med FK. MC8a A/B-matrisen
  (en tenant ser aldri en annens rader, i begge retninger) kjører automatisk for dem.
- **Append-only:** `org_lifecycle_events` avviser `UPDATE`, `DELETE` og `TRUNCATE` (triggere), og hver endring av `lifecycle_state` krever en hendelse i samme transaksjon (utsatt vakt) som gjelder NØYAKTIG overgangen (fra- og til-tilstand).
- **INSERT-vakter mot en kompromittert runtime (fiks-runde 1):** runtime-rollen (NOSUPERUSER, NOBYPASSRLS) har `INSERT` på `organizations` og `org_lifecycle_events`. `BEFORE INSERT`-vakter (`organizations_insert_guard`, `org_lifecycle_events_insert_guard`;
  kun for roller uten SUPERUSER/BYPASSRLS, så admin-banen - bakfylling 161, eier-CLI, restore, fixtures - er uberørt) sørger for at runtime (a) kun kan opprette en profil i `active` (aldri `deleted`/`archived` uten hendelse), og (b) kun kan skrive en
  hendelse som beskriver profilens FAKTISKE tilstand og kjeder seg på forrige hendelse (i praksis bare opprettelseshendelsen «historikk starter her»), med `occurred_at` og `txid` satt av databasen. `ownership_relation = 'external'` kan runtime
  fortsatt sette ved opprettelse (provisjonering gjør det). **Ærlig grense:** hendelsene er ikke manipulasjonssikre mot en kompromittert ADMIN (migrate-rollen kan slå av triggere), og `reason`, `facts` og aktør i opprettelseshendelsen er skrevet av
  kalleren (samme tillitsnivå som `audit_events`).
  **`pg_temp`-skygging er stengt (fiks-runde 2):** begge vaktfunksjonene har `SET search_path = pg_catalog, public, pg_temp`. `TEMP` er et PUBLIC-privilegium, og uten dette kunne en kompromittert runtime skjule `pg_roles`, `organizations`, `org_lifecycle_events` og `tenants`
  med temp-tabeller og slippe forbi vaktene (bevist av en uavhengig reviewer; nå en permanent test). Privilegiet er ikke tilbakekalt (valgfri herding i rolle-bootstrap, ikke i migrasjonen: `REVOKE TEMP ON DATABASE ... FROM PUBLIC`). `occurred_at` er `clock_timestamp()` (innsettingsøyeblikket),
  ikke `now()`: tidslinjen (`ORDER BY occurred_at`, f.eks. `org-admin show`) følger radlåsens rekkefølge også når to overganger overlapper, og flere overganger i én transaksjon får stigende tidsstempel.
  **Hendelsesvakten serialiserer ikke:** to samtidige FØRSTE hendelser («historikk starter her») for samme profil kan gi to rader (ingen lås, ingen unik delindeks på `from_state IS NULL`); tjenesten gjør én overgang per transaksjon og låser profilraden, og runtime skriver kun opprettelseshendelsen.
- **Fail closed:** ukjent status/tilstand/rolle gir aldri mer tilgang; skriveporten og oppstartsvakten feiler lukket; en ukjent tilstand har ingen kapabiliteter.
- **Backup/restore (to feil funnet og rettet av denne pakken):** (1) `BackupService.restore` sendte `text[]`-kolonner som JSON-tekst («[]») og stoppet hele restoren med `malformed array literal` så snart `person_tenants.org_roles` fantes
  (gjelder også flagg AV, siden migrasjonen alltid anvendes); (2) `SET session_replication_role = replica` lekket til pool-forbindelsen etter restoren (alle triggere, også vaktene, var avslått for senere spørringer) - nå `SET LOCAL`.
- **Fritekst lagres aldri rå (WP-SEC2 K7e):** `status_reason` (medlemskap) og hendelsens `reason`/`evidence_ref` (livssyklus) er eierens fritekst og lagres via `clipRedacted` (skann FØRST, kutt etterpå; maks 500 tegn for årsak og 200 for `evidence_ref`),
  så en hemmelighetslignende verdi ligger aldri rå i databasen. Revisjonsradene bærer ingen årsakstekst (kun tilstandspar og id-er). Navn og juridisk identitet avvises i stedet for å redigeres (§6). De seks (fil, tabell)-parene som skriver fritekst er
  klassifisert i `modules/core/test/fixtures/secret-sink-baseline.json` (fire `verified`, to `safe`), og `wpsec2-sink-guard` feller en ny, uklassifisert skriving.
- **Ingen personnavn, selskapsnavn eller kontaktdata** i kode, tester, fixtures eller dokumenter (generiske betegnelser og oppdiktede id-er).

## 12. Mutanter

**155 mutanter, 155 drepet, 0 overlevende** (krav: minst 40; 101 opprinnelige + 54 fra fiks-runde 1; alle 155 kjørt mot treet etter fiks-runde 1). Hver mutant er én endring av produksjonskode eller migrasjons-SQL (feil rolle/grense/vindu, fail-open, fjernet vakt, byttet operator, fjernet bekreftelse ...) som anvendes alene i arbeidstreet,
kjøres mot de målrettede testene (`--bail=1`) og rulles tilbake uansett utfall; «drept» = minst én test feiler. Basislinjen (uendret kode) er grønn for alle testfilene som brukes. Driveren og katalogen (`mutate.mjs`, `mutants.mjs`) ligger i byggerens notater
(`/tmp/pg-home/mc2-notes/`), ikke i repoet: den skriver til kildefiler og skal aldri kunne kjøres ved en feil.

| Område | Mutanter | Hva de angriper | Drept av |
|---|---|---|---|
| contracts (`organization.ts`) C01-C26 | 26 | ulovlig overgang, kapabiliteter, fail-open for ukjent tilstand, fakta/evidens-krav, selv-overgang, tom årsak, karens (dager og grense), revoked-overgang, vindusgrenser, Day-1-liste, duplikate roller, legacy-rolle, relasjon invertert, vakt-filter, jurisdiksjon/registreringsnr, `.strict()`, flagg med trim | `organization.test.ts` (håndskrevne matriser) |
| identitet I01-I06 | 6 | `LEFT JOIN` -> `JOIN`, `sessions_allowed` -> `writes_allowed`, avslagsgrunn, `membershipV2:false` = PÅ, detalj i audit, utløpt medlemskap | `wpmc2-identity-v2` |
| livssyklus og skriveport (tjeneste) L01-L07 | 7 | tenant uten profil nektes, port feiler åpent, karens kan attesteres, uten radlås, audit-type, ukjent aktør, porten leser feil kapabilitet | `wpmc2-org-lifecycle` |
| medlemskapstjeneste M01-M06 | 6 | siste eier kan fjernes (to varianter), suspendert eier teller, samme roller = endring, samme status, aktør ikke kontrollert | `wpmc2-membership-service` |
| org-profil P01-P02 | 2 | feil relasjon i oppstartsvakten, bakfylling uten admin-krav | `wpmc2-org-profile` |
| provisjonering V01-V10 | 10 | vakten fjernet, flagg default PÅ, MC-input uten flagg, initiator medlem av ekstern, relasjon alltid eier-kontrollert, replay-logikk, `ON CONFLICT` med mål (RLS), gjentakelse mot suspendert org, eksisterende tenant gjort ekstern, eierhandlinger byttet | `wpmc2-provisioning` |
| fritekst (WP-SEC2 K7e) K01-K10 | 10 | navn, visningsnavn, juridisk navn og registreringsnummer skannes ikke (fire varianter), skanneren feller aldri, feilen ekkoer teksten, `status_reason` / hendelsens `reason` / `evidence_ref` lagres rå (bare kuttet, ikke skannet), hendelsesårsak uten kutt og redigering | `wpmc2-provisioning`, `wpmc2-membership-service`, `wpmc2-org-lifecycle` |
| skriveport i ToolGateway G01-G05 | 5 | kun klasse D nektes, unntak fjernet, kastet port tillater, nektelse ignorert, lesing nektes i stedet for skriving | `wpmc2-org-write-gate` |
| api A01-A13 | 13 | MC-felt alltid tillatt, `null` som utelatt, vaktfeil ikke 409, owner_tenants ikke gitt til vakten, oppstartsvakt fjernet, flagg invertert, identitet uten membershipV2, karens attesterbar i CLI, feil `--confirm` (to), duplikate flagg, MC-flagg uten flagget, backfill uten typet bekreftelse | `wpmc2-provision-route-cli`, `wpmc2-startup-wiring`, `wpmc2-org-admin-cli` |
| backup/restore B01-B02 | 2 | `SET` i stedet for `SET LOCAL`, arrays som JSON-tekst | `wpmc2-backup-restore` |
| migrasjon 160/161 S01-S14 | 14 | ulovlig par i events-CHECK og org-vakt, epoke ikke økt / direkte skrivbar, events kan oppdateres, uten FORCE RLS, UPDATE-grant, INSERT-grant, relasjon uforanderlighet av, policy `USING (true)`, bakfylling gjetter eier / personlige tenants / ekstern / overskriver eier | `wpmc2-schema`, `wpmc2-migration` |
| fiks-runde 1: delt medlemskapsfragment F01-F08 | 8 | status svekket, ingen startgrense, startgrense eksklusiv, ingen utløpsgrense, utløpsgrense inklusiv, organisasjonsbetingelsen invertert / utledet av `writes_allowed` / mot feil tenant | `wpmc2-fix1-readers` |
| fiks-runde 1: godkjenner, innrullering og wiring F09-F12, F22-F24 | 7 | registeret og innrulleringen PÅ som standard, fragmentet kun ved AV, innrullering uten fragmentet, api-registeret / api-innrulleringen / worker-registeret uten flagget | `wpmc2-fix1-readers`, `wpmc2-startup-wiring` |
| fiks-runde 1: tenant-katalog og `/tasks/submit` F13-F21 | 9 | uten filter returneres ingenting, filteret invertert, fail open ved filterfeil, setteren installerer ikke, oppstarten installerer ikke filteret, `/tasks/submit` ignorerer / inverterer nektelsen, ruten får ingen port, feil tenant sjekkes | `wpmc2-fix1-readers`, `wpmc2-fix1-tasks-gate`, `wpmc2-startup-wiring` |
| fiks-runde 1: databasevakter F25-F39 | 15 | profil i hvilken som helst tilstand, profilvakten også for admin, hendelsesvakten invertert, ingen tilstands-/kjedekontroll, `occurred_at`/`txid` ikke satt av databasen, kryss-tenant gir tilstandsfeil i stedet for RLS, karens fjernet / 7 døgn / feil retning, `lifecycle_changed_at` skrivbar, hendelsen trenger ikke riktig fra-/til-tilstand, kjeden mot første i stedet for siste hendelse | `wpmc2-fix1-schema`, `wpmc2-schema` |
| fiks-runde 1: C1, K7e i standardstien, CHECK-drift, testhull F40-F54 | 15 | C1 tillatt (to grenser i kontrakten, to i navnet), navn/visningsnavn uten C1-kontroll, standardstien skanner ikke / skanner bare ved AV, CHECK-drift ikke mappet / mappet på feil SQLSTATE, P09 (ekstern profil godtatt), M60 (manglende rad slipper inn), M50/M57 (eier-valg teller ikke-aktive eiere), kontrollspørring 3 vakuøs igjen | `organization.test`, `wpmc2-provisioning`, `wpmc2-identity-v2`, `wpmc2-org-profile`, `wpmc2-runbook` |

Første kjøring drepte 89 av 91; de to overlevende var **testhull** (ikke ekvivalente) og er rettet med nye tester, deretter drept: **V06** (en ny profil på en tenant fra eldre kode skal revideres som `tenant.business_provisioned`, ikke `_replayed`)
og **S01** (hendelsestabellens CHECK mot ALLE 36 par - `archived>active` slapp inn fordi bare tre ulovlige par var testet). Ingen mutant er ekvivalent. K01-K10 (fritekst) ble alle drept ved første kjøring av de tre testene som WP-SEC2 K7e la til. Fiks-runde 1: alle 54 nye mutanter (F01-F54) ble drept ved første kjøring, og de fire testhullene reviewerne fant (P09, M60, M31, M50/M57) er nå permanente tester og egne mutanter (F50, F51, F37, F52/F53).

## 13. Kjente begrensninger, gjeld og NOT VERIFIED

- **NOT VERIFIED:** ikke kjørt mot NAS-ens ekte Postgres/Docker; ingen ende-til-ende-kjøring av api- og worker-prosessene med flagget PÅ mot ekte NAS (oppstartsløpet er dekket av kildevakter og av `startMcMembershipV2`-testene mot embedded Postgres);
  ingen lasttest av skriveportens ekstra spørring per skrivende verktøykall (én enkel indeksert lesing per kall, kun med flagget PÅ); ingen uavhengig review ennå.
- **Sveipene er ikke per organisasjon (MC-9):** en `external` tenant har `kind = 'business'` og står derfor i `jarvis_list_business_tenant_ids()` som alle business-sveipene (åpne løkker, scoring, brief, finans, vekst) går gjennom med DELT credentials.
  Med flagget PÅ utelater katalogen (`listBusinessTenantIds`) organisasjoner uten skrivetilgang (§4), men en AKTIV ekstern organisasjon er fortsatt med. Det er trygt per nå fordi `credentialBinding` nekter eier-tilkoblede credentials for en tenant utenfor
  `owner_tenants`; per-organisasjon-sveip og -credentials er MC-9. Ikke koble connectorer eller persondata for en ekstern organisasjon før MC-9; eierhandlingene for en ekstern tenant sier det. Før persondata kobles inn kreves databehandleravtale (HF3 §1.2).
- **Hva livssyklusen IKKE stenger (DEFERRED til MC-9; M2):** webhook-rutene (tenanten avgjøres først inne i tjenestene etter signaturen), chat-/minnepersistens for en `suspended`/`offboarding` organisasjon (sesjoner er tillatt) og andre direkte skrivere uten om
  verktøykall. Skriveporten gjelder KUN verktøykall klasse B-D (pluss `/tasks/submit` og tenant-katalogen, §4). Se også eierhandlingen i §7: ikke slå flagget PÅ for EKSTERNE organisasjoner i produksjon før MC-9.
- **Øvrige `person_tenants`-lesere (DEFERRED til MC-7; F1/L6):** `modules/conversation-graph/src/service.ts` (`linked_person_id`) og `modules/business/src/pipeline-service.ts` (`assertMember`, tildelt person) spør kun «finnes personen som medlem av tenanten?» som REFERANSEKONTROLL
  (de erstatter en tenant-kryssende FK; de avgjør ikke tilgang for den handlende personen) og er ikke endret: et tilbakekalt medlem er fortsatt «referert» (raden beholdes bevisst).
  **`modules/context/src/family/service.ts` er annerledes:** `isEnrolled` (`verifiedDataTenant`, før skriving, og for subjekt-personen ved hver lesing av en delt kategori) er en TILGANGSKONTROLL, og et suspendert eller tilbakekalt medlem passerer den fortsatt (også med flagget PÅ). Det er DEFERRED til MC-7,
  med samme eierhandling som over (§7): ikke slå flagget PÅ for EKSTERNE organisasjoner i produksjon før MC-7/MC-9 er levert, og bruk ikke familie-/delt-rom-flaten for en organisasjon. `apps/api/src/control-center/authority.ts` leser `pt.role` uten status (kun visning, ingen avgjørelse).
  MC-7 avgjør om alle disse skal kreve et brukbart medlemskap (da med `USABLE_MEMBERSHIP_SQL`, og et flagg inn i hver tjeneste).
- **`membership_epoch` (MC-7 må vite):** epoken økes av ALLE UPDATE-veier (også `ON CONFLICT DO UPDATE` og `MERGE`) og kan ikke skrives direkte, men den nullstilles til 1 ved DELETE+INSERT av raden og kan settes fritt ved INSERT (runtime har INSERT). Før epoken brukes til
  grant-invalidering må grants bindes til (person, tenant, epoke) + radens identitet, eller en global sekvens brukes. `now()` er transaksjonens start: en lang transaksjon ser ikke et utløp som skjer underveis, og en suspensjon gjelder fra NESTE sjekk (ingen cache).
- **Små funn (dokumentert, ikke endret):** `org_lifecycle_events.actor_person_id` er en FK mot `people` og er dermed et globalt person-id-orakel (samme klasse som den eksisterende `person_tenants.person_id`-FK-en); bidi-/null-bredde-tegn og U+2028 godtas i `legal_name`
  (TS og DB); `scanForSecrets` gir falsk positiv kun for Luhn-gyldige kortnumre i et navn (9-sifrede organisasjonsnumre passerer); `161` bruker `ON CONFLICT DO NOTHING` uten mål, så en eldre `org_id`-kollisjon svelges (tenanten får verken profil eller feil, og oppstartsvarselet
  `mc_membership_v2_business_tenants_without_org_profile` fanger den) - bevisst, fordi en migrasjon som feiler stopper hele utrullingen og kollisjonen er praktisk umulig (`org-<tenant>`).
- **Tre uavhengige definisjoner av «brukbart medlem» (fiks-runde 2, INFO):** `USABLE_MEMBERSHIP_SQL` (`identity-service.ts`: godkjenner og innrullering), `USABLE_OWNER_SQL` (`membership-service.ts`: siste-eier-vakten) og `checkAuthorizationOn` (SQL-henting + TS-avgjørelse). Kun tilstandslisten er delt (utledet av kontrakten);
  vindu-uttrykkene er tekstlig like i dag og holdes like av testene (224-cellers-matrisene), ikke av kode.
- **Katalogfilteret (fiks-runde 2, INFO):** `limit` (200/1000) brukes FØR filteret, så utelatte organisasjoner opptar plasser (relevant først over 200 business-tenanter); filteret er serielt (en kort transaksjon per tenant) og uten tidsgrense (en hengende port stopper katalogen); `listAllTenantIds`-sveipene
  (minne, retensjon, lokasjon, helse, syn, ledger, vakthund) er bevisst ufiltrert. En feil i filteret utelater tenanten (feiler lukket) og telles som `filter_errors` i loggen `business_tenants_excluded_by_org_lifecycle`; et filter som tømmer en ikke-tom katalog gir varselet `business_sweeps_no_active_business_tenants`.
  `POST /tasks/submit` svarer 403 `task_rejected` også når porten er utilgjengelig (infrafeil, ikke nektelse), konsistent med verktøyporten: en klient kan tolke en forbigående DB-feil som permanent.
- **Backup-endringen er flagg-uavhengig:** `modules/watchdog/src/backup.ts` (`SET LOCAL` og `text[]`-kolonner som arrays) er en bugfiks som gjelder også med flagget AV.
- **Erasure dekker IKKE `org_lifecycle_events`:** gjeldsregister (`APPEND_ONLY_EVIDENCE`) i `d395-erasure-coverage.test.ts`, ikke en løsning. Tabellen har FK mot `tenants` uten `ON DELETE CASCADE` og aktør-person-id i klartekst. Sletting av en
  organisasjon (og dermed koblingen til `ErasureService`) er en senere pakke.
- **Ingen rute:** livssyklus og medlemskap endres kun via eier-CLI-en (admin-DB). En rute (med step-up og typet bekreftelse) og de nødvendige `UPDATE`-grantene hører til pakken som trenger dem.
- **Roller og grenser har ingen atferd** (WP-MC7: `authority_policies`); `security_tier` har ingen verdier; `business_units` er tom og ubrukt; `budgets` er DEFERRED til MC10.
- **Eierskapsoverdragelse** (`external` <-> `owner_controlled`) er ikke bygget som funksjon, kun beskyttet (trigger + revisjon).
- **Bakfyllingens eier-gjetting:** tenants uten nøyaktig én aktiv `owner` får uavklart eier og må avklares av eieren (§7 trinn 3).
- **Program-indeksen** (`config/program`) er ikke oppdatert med de nye filene/tabellene (eies av program-governance-pakken; forslag i sluttrapporten). `program-index-fix1-sql.test.ts` pinner IKKE lenger et eksakt tabelltall (kun 182 tabeller til og med migrasjon 148, og minst 182 totalt), så de to nye tabellene (`org_lifecycle_events`, `business_units`) krever ingen endring der.
- **Samtidige pakker:** pinnede tall som MC8a-baselinen (tak 27) endres av hver pakke som legger til tabeller eller tenant-først-indekser; slå dem sammen ved merge. Pin aldri eksakte tabelltall: den statiske MC8a-oppsummeringen
  (`mc8a-schema-classes-static.test.ts`) er EKSAKT og flettesikker ved at den regner baseline + det de nye, annoterte migrasjonene selv erklærer (samme tekst som MC1a sin versjon, så grenene flettes uten konflikt).

## 14. Referanser

`docs/runbooks/WPMC8A_SCHEMA_CLASSIFICATION.md` (klassifisering og lint), `docs/runbooks/WPD2_BUSINESS_OS.md` (provisjonering), `docs/runbooks/NAS_UPDATE_HF1_HF2.md` (oppdatering), `docs/security/PROCESSING_INVENTORY.md`, `docs/DATA_ERASURE.md`,
D-21 (org = tenant), D-41/D-64 (connector-/kjernegrense; ingen ny leverandør her), D-496/D-497 (byggekrav og lead-beslutninger).
