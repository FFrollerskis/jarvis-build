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

Nivået **håndhever ingenting ennå** utover seg selv: ingen annen funksjon leser det for å nekte noe. Det er et register (og senere grunnlaget for EmpireGrant i del b). `organizations.security_tier` (Company Lock; kolonnen fra migrasjon 160, det lukkede vokabularet fra 168) er en annen, uavhengig kolonne og røres ikke.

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
| - connectorer et klasse D-verktøy kan nå via `connector_ids_for` (comms, telefoni, finans: `slack`, `discord`, `whatsapp`, `twilio`, `telnyx`, `microsoft_outlook`, `fiken`, `stripe`, `vipps`, `neonomics`) | også når verktøyene er avslått (samme svar i api og CLI) | autoritet `D` |
| `secret_refs` med `risk_class = 'special'`, ikke `revoked`/`retired` | levende root-/recovery-hemmelighet | `recovery_root` (T4) |
| `comms_authorized_accounts` (`active`) | eier-autorisert sendekonto (`comms.send` er klasse D) | `business_app`, autoritet `D` |
| `bank_consents` (`created`, `authorization_required`, `active`; ikke tilbakekalt/utløpt) | `ais` = lesing; `pis`/`ais_pis` også betaling | `financial_read`, `financial_reporting`, (`payment_write`) |
| `bank_accounts` (aktiv) | | `financial_read`, `financial_reporting` |
| `provider_cards` (ikke `closed`), `payment_intents` (ikke `cancelled`/`failed`), `finance_vendor_provider_bindings` (`active`) | betalingsevne | `payment_write` |
| `business_contacts`, `business_companies`, `support_tickets`, `product_usage_accounts` | finnes | `customer_data` |
| `contracts` | finnes | `confidential_ip` |
| `person_tenants` (aktiv, innenfor gyldighetsvinduet, ikke eier etter EFFEKTIV rolle: typede roller vinner over den eldre `owner`-etiketten; virksomhetens registrerte eierperson telles aldri) | finnes | `employee_data` |

Eksempel: én GitHub-kobling gir T3 (autoritet `D`); én Vercel-kobling med lite følsomme data gir T2 (produksjonssystem, ingen klasse D-verktøy).

api-en leser som runtime-rollen med virksomhetens tenant-kontekst og alle minnerom åpnet (ellers ville romregler skjult rader og gitt et for lavt gulv). CLI-en og kroken etter en tilkoblingsendring leser med admin-poolen, der RLS ikke gjelder: hver spørring filtrerer derfor eksplisitt på tenant (testet).

**Kjente hull. Gulvet kan bli for LAVT:**
- Kun **registrerte** koblinger telles. Eldre, miljøkonfigurerte connectorer uten rad i registeret vises ikke. Med `JARVIS_MC_CONNECTIONS=enforce` er registeret eneste vei; uten det bør virksomhetens koblinger registreres før nivået brukes til noe.
- En delt leverandør-credential (Google, Microsoft) telles for connectoren som eier verktøyene: en Google Calendar- eller Sheets-kobling alene gir ikke klasse D, selv om tokenet også brukes av Gmail og Drive.
- Connectorklassen leses fra `productionConnectorDefinitions()`, et håndført speil av connector-verktøyene, ikke av alt api-et registrerer: et nytt verktøy utenfor speilet med en connectors credential hever ikke klassen av seg selv. Testen `wpmce1-catalog` feller en slik klasse C/D-definisjon; klasse B og lavere sjekkes ikke.
- Kun hemmeligheter som er registrert i `secret_refs` teller.
- Helsedata brukes bevisst IKKE: helsetabellen er lukket for alle moduler utenom helsemodulen og slettekjeden (utførelsesvern, vakten i `wpg2-health-intake`), så en virksomhet med helseobservasjoner får ikke høyere gulv av dem. Å endre det krever en navngitt beslutning (DEFERRED).
- Det finnes ingen autoritativ kilde for regulatoriske flagg (`financial_regulated`, `health_regulated`, `special_category_personal_data`, `critical_infrastructure` osv. settes aldri i dag), og ikke for signalene `payroll_system`, `security_admin`, `ownership_control`, `root_cloud_ownership`, `authority_plane`, `security_constitution` eller dataklassene `payroll_data`, `legal_privileged`, `regulated_data`, `security_critical`. Av T4-signalene kan i dag bare `recovery_root` utledes.

**Gulvet er bevisst strengt og kan bli HØYERE enn nødvendig:** enhver kunde-, sak- eller kontraktrad teller uansett status, enhver registrert kobling teller (også `pending`), connectorklassen avledes av verktøyene og ikke av hva akkurat dette tokenet kan, og comms-/finansconnectorene har klasse `D` også når verktøyene er avslått. Nivået senkes aldri automatisk; eieren kan senke det (aldri under gulvet).

## 4. Slik endres nivået (klasse D)

1. Les: `POST /empire/tier` `{ "grant_token": ... }` -> `data.stored.tier`, `data.stored.tier_epoch`, `data.floor`, `data.inventory_digest`.
2. Eierens enhet signerer et godkjenningsobjekt (`ApprovalObject`, samme kontrakt som alle klasse D-løp) med `tool_id="empire_tier"`, `action="set_tier"`, `parameters={tenant_id, from_tier, to_tier, inventory_digest, tier_epoch}`, en engangs-ID på høyst 200 tegn og kort TTL.
3. `POST /empire/tier/change` `{ grant_token, from_tier, to_tier, inventory_digest, tier_epoch, approval }`.

Rekkefølge i koden: kropp/grant (identitetsfelt i kroppen avvises) -> kun suveren eier (`403 owner_required`) -> step-up (signert enhet og eier-kanal) -> felt -> **godkjenning kreves også av den suverene eieren** -> lengden på engangs-ID-en -> avstemming (tvungen heving skjer først) -> forhåndskontroll -> `PolicyGateway` (kill switch, enhet og eierrolle, signatur, parametre, utløp) -> engangs-ID forbrukes -> skriving under lås med ny kontroll av alt. Databasen krever i tillegg den forbrukte raden i `approvals` og en `owner_change`-hendelse med samme ID. Epoken i parametrene gjør at en gammel, ubrukt godkjenning ikke kan tas i bruk igjen når samme nivå og inventar senere gjenoppstår.

| Svar | Betyr |
|---|---|
| `403 owner_required` / `step_up_required` | ikke suveren eier / kanal eller enhet holder ikke |
| `403 policy_denied` (`class_d_*`) | godkjenningen mangler, er feil, utløpt, allerede brukt, signert av feil enhet/tenant eller for andre parametre (også en annen epoke) |
| `403 policy_denied` `approval_nonce_too_long` | engangs-ID-en er over 200 tegn; ingenting er forbrukt |
| `403 policy_denied` `kill_switch_active` | bremsen er på; godkjenningen er ikke forbrukt |
| `403 change_rejected` `below_floor` | målet er under gulvet |
| `409 change_rejected` `stale_tier` (annet nivå ELLER annen epoke)/`stale_inventory`/`no_change`/`not_active`/`not_assigned`/`unresolved` | tilstanden har endret seg siden eieren så den |

Forhåndskontrollen avviser (`change_rejected`) uten å forbruke godkjenningen. Alt kontrolleres likevel en gang til under lås ETTER at engangs-ID-en er forbrukt: endres tilstanden i det vinduet, kommer `409 change_rejected` med godkjenningen brukt opp. Les derfor på nytt og signer alltid en NY godkjenning etter et avslag.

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

**Forutsetning (eierhandling):** eieren godkjenner nivåvokabularet (ressurstyper, dataklasser, regulatoriske flagg og autoritetsavbildningen i `modules/empire/src/tiers.ts`) som del av sikkerhetskonstitusjonen (D-491, D-536(b)). Til det er gjort, er vokabularet en foreslått standard og flagget skal ikke slås på.

1. Deploy koden (migrasjon 191 kjøres av `migrate` som vanlig). Ingenting endrer oppførsel.
2. `ops/nas/empire-tier.sh` krever `JARVIS_EMPIRE=on` i `.env`. Sett den og `JARVIS_MC_MEMBERSHIP_V2=true` (se `WPMC2_ORG_SCHEMA.md`), og start api på nytt. Oppstartsloggen skal si `empire_tier_enabled`.
3. `ops/nas/empire-tier.sh status` (skriver ingenting). Les årsakene; en virksomhet som er `UAVKLART` har enten ingen organisasjonsprofil, en ukjent connector eller en kilde som ikke kan leses.
4. `ops/nas/empire-tier.sh reconcile --all` (dry-run), deretter `--confirm all`.
5. Kontroller seksjonen i Sikkerhet-senteret for hver virksomhet.

**Ugyldig flaggverdi** (alt annet enn `on`, `off` eller tomt) stopper også `connections-main.ts`, inkludert tilbakekalling av koblinger. Rett verdien før du bruker den, også i en nødsituasjon.

**Rollback:** sett `JARVIS_EMPIRE` av og start på nytt. Ingen data slettes (forward-only), og ingen annen funksjon avhenger av tabellene. Registerradene beholdes ved sletting (identitets-/strukturrader); hendelsene er append-only bevis og omfattes ikke av noen slettingsplan (kjent gjeld).

## 7. Kjente grenser og NOT VERIFIED

Kjente grenser:
- Inventaret låses ikke under en endring: en kilde som committes samtidig, kan gi lagret nivå under gulvet til neste avstemming (effektivt nivå er alltid maks av lagret nivå og levende gulv).
- `reconcile --all` tildeler også nivå til virksomheter med `ownership_relation = 'external'` (kun nivået, ingen tilgang).
- Databasevaktene stopper ikke en kompromittert runtime med fri SQL fra å sette inn en egen `approvals`-rad og dermed endre nivået, eller fra å skrive om lagret gulv og avtrykk uten hendelse. Et nivå eieren har hevet over gulvet kan da gå tapt; effektivt nivå går aldri under det levende gulvet.
- Den logiske (Tier-1) sikkerhetskopien bevarer nivå og historikk, men ikke alle inventarkilder (bank, kort, betalingsutkast, kunder, kontrakter, saker, sendekontoer og leverandørbindinger): etter en slik restore kan det levende gulvet bli lavere enn før, mens lagret nivå holder. Databasedumpen på NAS-en (`ops/backup`) tar alle tabeller.

NOT VERIFIED:

- Ingenting er kjørt på NAS-en: `ops/nas/empire-tier.sh` (via docker compose) er kun syntakssjekket; CLI-en er kjørt direkte med Node.
- Klasse D-signering fra eierens faktiske enhet (se §4).
- Samspill med `JARVIS_AUTHORITY_V2` i `enforce` for det nye verktøy-ID-et `empire_tier`.
- Volum/ytelse (avledningen er noen få `EXISTS`-spørringer per virksomhet; ikke målt).

## 8. Tester

`pnpm exec vitest run --maxWorkers=2 modules/empire-runtime/test apps/api/test/wpmce1-flow.test.ts apps/api/test/wpmce1-center.test.ts apps/api/test/wpmce1-catalog.test.ts modules/empire/test`

`wpmce1-flow.test.ts` starter `main.ts` og CLI-ene som egne prosesser mot ekte Postgres (flagg PÅ og AV).

Systemvaktene (`modules/system/test/guard`) går i standard-suiten. Systemflytene (`pnpm test:system`, se `SYSTEM_FLOWS.md`) har flagget PÅ i full-profilen (`infra/local/profiles/full.env`) og prøver rutene kryss-tenant (XX-03) og tilbakerulling (XX-04).
