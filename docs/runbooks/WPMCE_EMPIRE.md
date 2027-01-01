# WP-MCE1: sikkerhetsnivå per virksomhet (T1-T4)

**Status: BYGGET OG TESTET I SANDKASSEN, DORMANT BAK `JARVIS_EMPIRE` (AV som standard). IKKE KJØRT MOT NAS-en, IKKE DEPLOYET, INGENTING ER `VERIFIED`.**
Dette er Empire **del a**. Del b (EmpireGrant-utstedelse) og del c (navigasjonsruter) er ikke bygget. Kjernen (`modules/empire`: gulvalgebra, grant-kontrakt, tripwires) er beskrevet i `WPMCE0_EMPIRE_CORE.md` og er ikke endret.
Migrasjon: **191** (`modules/core/src/db/migrations/191_entity_security_tiers.sql`), forover-only. Ingen ny leverandør, SDK eller hemmelighet.

## 1. Hva dette gir (og ikke gir)

Hver virksomhet (tenant med organisasjonsprofil) får ett lagret sikkerhetsnivå **T1-T4** og et **gulv** som regnes ut deterministisk av det som faktisk er registrert om virksomheten. Nivået:

- kan aldri settes under gulvet, heller ikke med godkjenning;
- heves automatisk og obligatorisk når gulvet stiger (ny kapabilitet), uten godkjenning (strengeste utfall), med egen hendelse og revisjon;
- senkes aldri automatisk: faller gulvet, blir nivået stående til eieren selv senker det;
- endres av eieren (opp eller ned) KUN som klasse D med signert godkjenning.

Nivået **håndhever ingenting ennå** utover seg selv: ingen annen funksjon leser det for å nekte noe. Det er et register (og senere grunnlaget for EmpireGrant i del b). `organizations.security_tier` (Company Lock, migrasjon 167) er en annen, uavhengig kolonne og røres ikke.

## 2. Koblet / ikke koblet

| Del | Status | Hvor |
|---|---|---|
| Register og historikk (ORG_OWNED, RLS FORCE, append-only) | koblet (med flagg PÅ) | migrasjon 191 |
| Avledning av gulv, tildeling, tvungen heving | koblet | `modules/empire-runtime/src/` (`inventory.ts`, `inventory-source.ts`, `store.ts`) |
| `POST /empire/tier`, `POST /empire/tier/change` | koblet i `apps/api` | `apps/api/src/empire-routes.ts`, `empire-tier-service.ts`, `empire-wiring.ts` |
| Lesevisning i Sikkerhet-senteret (seksjonen `empire_tier`) | koblet | `apps/api/src/control-center/empire-tier.ts` |
| CLI `ops/nas/empire-tier.sh` (status, avstem) | koblet | `apps/api/src/empire-tier-cli.ts`, `empire-tier-main.ts` |
| Avstemming etter tilkoblingsendring (`connections-main.ts ... --confirm`) | koblet (kun denne veien) | `apps/api/src/connections-main.ts` |
| Avstemming ved tilkobling gjennom andre veier (OAuth-callback, dashbord, legacy env) | **IKKE** koblet: fanges ved neste lesing/verifikasjon/CLI | - |
| `EntityStateSource` for grant-verifikasjon | bygget, **ingen produsent kaller den** (del b) | `modules/empire-runtime/src/state-source.ts` |
| EmpireGrant, navigasjon, aggregat-cache | **IKKE** bygget | del b/c, MCE3 |
| Planlagt jobb | **ingen** (bevisst) | - |

## 3. Kilde -> signal

Gulvet er maks av gulvene til signalene (gulvtabellen i `modules/empire/src/tiers.ts`). Uleselig kilde eller ukjent verdi gir **uavklart**: ingen tildeling, ingen endring, ingen grant (aldri et lavere gulv).

| Autoritativ kilde | Regel | Signal |
|---|---|---|
| `organizations.lifecycle_state` | `active` aktiv; `suspended`/`offboarding`/`archived` suspendert; `delete_pending`/`deleted` fjernet | livssyklus (ikke et gulv) |
| `service_connections` (status `pending`, `active`, `degraded`, `suspended`) | enhver kobling | ressurs `business_app` |
| - connector `vercel`, `cloudflare`, `grafana`, `prometheus`, `sentry` | produksjonssystem | `production_system` |
| - `data_class` på koblingen | `PUBLIC_OR_LOW_SENSITIVITY` -> `public`; `PRIVATE` -> `customer_data`; `BUSINESS_CONFIDENTIAL` -> `confidential_ip`; `SECRET_RESTRICTED` -> `high_sensitivity` | dataklasse |
| - `mode = delegated_user` | | `employee_data` |
| - connectorkategori `finance` eller `mode = restricted_finance` | klasse C eller D hos connectoren gir i tillegg betaling | `financial_read`, `financial_reporting`, (`payment_write`) |
| - høyeste capability-klasse blant produksjonsverktøyene connectoren eier | avledet av det eksisterende connector-registeret | autoritet `A`-`D` |
| `bank_consents` (`created`, `authorization_required`, `active`; ikke tilbakekalt/utløpt) | `ais` = lesing; `pis`/`ais_pis` også betaling | `financial_read`, `financial_reporting`, (`payment_write`) |
| `bank_accounts` (aktiv) | | `financial_read`, `financial_reporting` |
| `provider_cards` (ikke `closed`), `payment_intents` | | `payment_write` |
| `business_contacts`, `business_companies` | finnes | `customer_data` |
| `contracts` | finnes | `confidential_ip` |
| `person_tenants` (aktiv, ikke eier, innenfor gyldighetsvinduet) | finnes | `employee_data` |

Alle tabeller leses som runtime-rollen med virksomhetens tenant-kontekst og alle minnerom åpnet (ellers ville romregler skjult rader og gitt et for lavt gulv).

**Kjente hull (gulvet kan bli for LAVT, ikke for høyt):**
- Kun **registrerte** koblinger telles. Eldre, miljøkonfigurerte connectorer uten rad i registeret vises ikke. Med `JARVIS_MC_CONNECTIONS=enforce` er registeret eneste vei; uten det bør virksomhetens koblinger registreres før nivået brukes til noe.
- Helsedata brukes bevisst IKKE: helsetabellen er lukket for alle moduler utenom helsemodulen og slettekjeden (utførelsesvern, vakten i `wpg2-health-intake`), så en virksomhet med helseobservasjoner får ikke høyere gulv av dem. Å endre det krever en navngitt beslutning (DEFERRED).
- Det finnes ingen autoritativ kilde for regulatoriske flagg (`financial_regulated`, `health_regulated`, `special_category_personal_data`, `critical_infrastructure` osv. settes aldri i dag), og ikke for signalene `payroll_system`, `security_admin`, `recovery_root`, `ownership_control`, `root_cloud_ownership`, `authority_plane`, `security_constitution` eller dataklassene `payroll_data`, `legal_privileged`, `regulated_data`, `security_critical`. Ingen av T4-signalene kan derfor utledes i dag.

## 4. Slik endres nivået (klasse D)

1. Les: `POST /empire/tier` `{ "grant_token": ... }` -> `data.stored.tier`, `data.floor`, `data.inventory_digest`.
2. Eierens enhet signerer et godkjenningsobjekt (`ApprovalObject`, samme kontrakt som alle klasse D-løp) med `tool_id="empire_tier"`, `action="set_tier"`, `parameters={tenant_id, from_tier, to_tier, inventory_digest}` og kort TTL.
3. `POST /empire/tier/change` `{ grant_token, from_tier, to_tier, inventory_digest, approval }`.

Rekkefølge i koden: kropp/grant (identitetsfelt i kroppen avvises) -> kun suveren eier (`403 owner_required`) -> step-up (signert enhet og eier-kanal) -> felt -> **godkjenning kreves også av den suverene eieren** -> avstemming (tvungen heving skjer først) -> forhåndskontroll -> `PolicyGateway` (kill switch, enhet og eierrolle, signatur, parametre, utløp) -> engangs-ID forbrukes -> skriving under lås med ny kontroll av alt. Databasen krever i tillegg den forbrukte raden i `approvals` og en `owner_change`-hendelse med samme ID.

| Svar | Betyr |
|---|---|
| `403 owner_required` / `step_up_required` | ikke suveren eier / kanal eller enhet holder ikke |
| `403 policy_denied` (`class_d_*`) | godkjenningen mangler, er feil, utløpt, allerede brukt eller signert av feil enhet/tenant; kill switch |
| `403 change_rejected` `below_floor` | målet er under gulvet; godkjenningen er IKKE forbrukt |
| `409 change_rejected` `stale_tier`/`stale_inventory`/`no_change`/`not_active`/`not_assigned`/`unresolved` | tilstanden har endret seg siden eieren så den; les på nytt og signer på nytt; godkjenningen er IKKE forbrukt |

**Ærlig avgrensning:** repoet har ingen klient (web/CLI) som lager klasse D-signaturen. Det gjelder alle klasse D-løp i dag, ikke bare dette. Endringen er verifisert med testenhetens nøkkel mot ekte prosesser, IKKE fra eierens faktiske enhet.

## 5. Flagg og forutsetninger

| Variabel | Krav |
|---|---|
| `JARVIS_EMPIRE` | kun eksakt `on`; tom/usatt/`off` = AV (identisk med forrige versjon: ingen SQL, rute, verktøy eller seksjon); annen verdi nekter oppstart |
| `JARVIS_MC_MEMBERSHIP_V2` | må være `true` når `JARVIS_EMPIRE=on`, ellers stopper api |
| `JARVIS_OWNER_EXTRA_TENANTS` | api-rutene gjelder kun virksomheten i sesjonen og kun for den suverene eieren der: en virksomhet utover `JARVIS_TENANT_ID` må stå i denne listen (egne virksomheter; eksterne avvises av medlemskapsvakten). CLI-en leser og avstemmer alle virksomheter |
| `JARVIS_MC_CONNECTIONS` | anbefalt `enforce` (se §3) |

Flaggene leses av `api` og `migrate` (compose: `infra/local/docker-compose.yml`).

## 6. Aktivering (eierens beslutning, klasse D)

1. Deploy koden (migrasjon 191 kjøres av `migrate` som vanlig). Ingenting endrer oppførsel.
2. `ops/nas/empire-tier.sh` krever `JARVIS_EMPIRE=on` i `.env`. Sett den og `JARVIS_MC_MEMBERSHIP_V2=true` (se `WPMC2_ORG_SCHEMA.md`), og start api på nytt. Oppstartsloggen skal si `empire_tier_enabled`.
3. `ops/nas/empire-tier.sh status` (skriver ingenting). Les årsakene; en virksomhet som er `UAVKLART` har enten ingen organisasjonsprofil, en ukjent connector eller en kilde som ikke kan leses.
4. `ops/nas/empire-tier.sh reconcile --all` (dry-run), deretter `--confirm all`.
5. Kontroller seksjonen i Sikkerhet-senteret for hver virksomhet.

**Rollback:** sett `JARVIS_EMPIRE` av og start på nytt. Ingen data slettes (forward-only), og ingen annen funksjon avhenger av tabellene. Registerradene beholdes ved sletting (identitets-/strukturrader); hendelsene er append-only bevis og omfattes ikke av noen slettingsplan (kjent gjeld).

## 7. NOT VERIFIED

- Ingenting er kjørt på NAS-en: `ops/nas/empire-tier.sh` (via docker compose) er kun syntakssjekket; CLI-en er kjørt direkte med Node.
- Klasse D-signering fra eierens faktiske enhet (se §4).
- Samspill med `JARVIS_AUTHORITY_V2` i `enforce` for det nye verktøy-ID-et `empire_tier`.
- Volum/ytelse (avledningen er noen få `EXISTS`-spørringer per virksomhet; ikke målt).

## 8. Tester

`pnpm exec vitest run --maxWorkers=2 modules/empire-runtime/test apps/api/test/wpmce1-flow.test.ts apps/api/test/wpmce1-center.test.ts modules/empire/test`

`wpmce1-flow.test.ts` starter `main.ts` og CLI-ene som egne prosesser mot ekte Postgres (flagg PÅ og AV).

Systemvaktene (`modules/system/test/guard`) går i standard-suiten. Systemflytene (`pnpm test:system`, se `SYSTEM_FLOWS.md`) har flagget PÅ i full-profilen (`infra/local/profiles/full.env`) og prøver rutene kryss-tenant (XX-03) og tilbakerulling (XX-04).
