# WP-MCE: sikkerhetsnivå per virksomhet (T1-T4) og eierens empire

**Status: BYGGET OG TESTET I SANDKASSEN, DORMANT BAK `JARVIS_EMPIRE` (AV som standard). IKKE KJØRT MOT NAS-en, IKKE DEPLOYET, INGENTING ER `VERIFIED`.**
Dette er Empire **del a** (nivåregisteret, §1-8, migrasjon 191) og **del b** (eierens empire og EmpireGrant-tjenesten, §9, migrasjon 192). Del b har **ingen kjørende sammensetning**: ingen rute, CLI eller oppstartskode konstruerer tjenesten. Del c (navigasjonsruter) er ikke bygget. Kjernen (`modules/empire`: gulvalgebra, grant-kontrakt, tripwires) er beskrevet i `WPMCE0_EMPIRE_CORE.md`.
Migrasjoner: **191** og **192** (`modules/core/src/db/migrations/`), forover-only. Ingen ny leverandør, SDK eller hemmelighet.

## 1. Hva dette gir (og ikke gir)

Hver virksomhet (tenant med organisasjonsprofil) får ett lagret sikkerhetsnivå **T1-T4** og et **gulv** som regnes ut deterministisk av det som faktisk er registrert om virksomheten. Nivået:

- kan aldri settes under gulvet, heller ikke med godkjenning;
- heves automatisk og obligatorisk når gulvet stiger (ny kapabilitet), uten godkjenning (strengeste utfall), med egen hendelse og revisjon;
- senkes aldri automatisk: faller gulvet, blir nivået stående til eieren selv senker det;
- endres av eieren (opp eller ned) KUN som klasse D med signert godkjenning.

Nivået **håndhever ingenting ennå** utover seg selv: ingen rute leser det for å nekte noe. Det er et register og grunnlaget for EmpireGrant (del b, §9, ikke koblet). `organizations.security_tier` (Company Lock; kolonnen fra migrasjon 160, det lukkede vokabularet fra 168) er en annen, uavhengig kolonne: nivåregisteret rører den ikke (del b teller endringene i den, se §9.3).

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
| `EntityStateSource` for grant-verifikasjon | bygget, brukt av grant-portene i §9 (som selv ikke er koblet) | `modules/empire-runtime/src/state-source.ts` |
| EmpireGrant, sammensetning, porter | bygget, **ikke koblet** (§9) | `modules/empire-runtime/src/` |
| Navigasjonsruter, aggregat-cache | **IKKE** bygget | del c, MCE3 |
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

## 9. Del b: eierens empire og EmpireGrant (WP-MCE2, bygget, ikke koblet)

### 9.1 Hva det er (og ikke er)

Eieren setter sammen et **empire** av egne virksomheter (historikkrader i hjemtenanten) og kan få et **EmpireGrant**: et kortlevd (høyst 5 minutter), engangs **navigasjonsbevis** over et sett virksomheter på **samme nivå**. Grantet er **aldri** en identitet, verktøy-, database- eller sesjonsautorisasjon; arbeid i en virksomhet krever fortsatt org-switch med egen sesjon (MC-3), og restricted finans krever fortsatt step-up der. Tjenesten er `createEmpireService` (`modules/empire-runtime/src/empire-service.ts`): `addEntity`, `removeEntity`, `list`, `issueGrant`, `navigate`, `revokeGrants`.

| Operasjon | Nødbrems av | Signert sesjonsgrant på eierkanal | Betrodd enhet |
|---|---|---|---|
| `addEntity`, `removeEntity`, `issueGrant`, `navigate` | kreves | kreves | kreves |
| `list` | nei | nei | kreves |
| `revokeGrants` (innstramming) | nei | nei | nei |

Alle krever i tillegg: kallerens sesjon i **hjemtenanten**, eksisterende, ikke tilbakekalt, ikke utløpt sesjonsgrant som stemmer med person, enhet og samtale; eier (portens `isOwner`, vurdert med radens kanal og styrke); enhet som er personens, ikke tilbakekalt og med uendret nøkkel; brukbart hjemmedlemskap. Alt leses på nytt fra databasen; klientens identitet brukes bare til sammenligning. **Del c må uansett autentisere med `SessionGrantService.verify` først** (enhetstillit-porten, Company Lock, kanalbinding, org-binding); tjenesten er et ekstra, smalere nyoppslag og erstatter aldri verify.

**Enhetstillit (MC-4a):** hver gang enhetsnøkkelen brukes leses enhetsraden på nytt: tilbakekalt enhet, fjernet eller byttet nøkkel og (unntatt `revokeGrants`) `trust_state` som ikke er `trusted` nekter alltid. Posture og minimumsversjoner vurderes i tillegg av SAMME `DeviceTrustGate` som `SessionGrantService` får, når sammensetningen gir den (`EmpireServiceDeps.deviceTrust`): i `enforce` nektes kallet (`device_not_trusted`, `device.trust_denied` revideres), i `observe` noteres `device.trust_would_deny` og ingenting endres (en feil i noteringen endrer heller ingenting). Gaten leses i `modules/empire-runtime/src/grant-presenter.ts` (hvert kall) og igjen i `modules/empire-runtime/src/grant-ports.ts` (ved epokelesingen, så en endring etter presentatørsjekken slår ut før grantet skrives eller godtas). `revokeGrants` går aldri gjennom gaten (innstramming).

### 9.2 Regler for sammensetning og utstedelse

- Kun virksomheter med brukbart medlemskap (status og gyldighetsvindu), organisasjonsprofil på en virksomhetstenant (`tenants.kind = 'business'`), `ownership_relation = owner_controlled` og livssyklus `active` kan inngå; høyst 64. `JARVIS_OWNER_EXTRA_TENANTS` er aldri en kilde til medlemskap.
- Uten brukbart medlemskap leses **ingenting annet** fra virksomheten; uten profil/eierskap leses verken nivå eller inventar.
- Utstedelse: alle oppgitte virksomheter må være med i empiren; ingen stille filtrering (ett avslag gir ingen grant); nivået avstemmes; **T4 aldri**, ulike nivåer aldri.
- Epokene leses **før** virksomhetene vurderes: alt som endres etterpå gjør grantet foreldet ved neste verifikasjon. Sammensetningen leses derfor på nytt etter øyeblikksbildet, så en samtidig fjerning gir avslag ved utstedelsen.
- Grantet bindes til sesjonsgrantets `grant_id` (ikke samtalesesjonen) og enhetsnøkkelens avtrykk, og lever aldri lenger enn sesjonsgrantet.
- `navigate`: verifisering (signatur, besittelsesbevis med enhetens Ed25519-nøkkel, epoker, tilstand, engangsforbruk) og deretter en **ny full kontroll** før oversikt og et rotert grant gis. Feiler den, gis ingen av delene; det brukte grantet forblir brukt.
- `revokeGrants` merker eierens ubrukte grants (alle, eller det ene med `jti`) og øker **alltid** empire-epoken i SAMME transaksjon, også når ingen rad merkes: et grant som utstedes eller roteres samtidig, og etterfølgeren til et alt forbrukt grant, blir foreldet (`stale_empire_epoch`). Kvitteringen teller bare merkede rader. Prisen ved tilbakekall av ett `jti`: eierens andre ubrukte grants blir også foreldet og må hentes på nytt (alternativet, å følge rotasjonskjeden, ville krevd en ny kolonne og mer logikk).
- Utstedernøkkelen er en prosessflyktig Ed25519-nøkkel (aldri lagret, logget, eksportert eller i miljøet). Omstart ugyldiggjør alle grants (de lever høyst 5 minutter); et ekte grant fra før en omstart meldes da som ugyldig signatur (kjent grense). **Del c må konstruere tjenesten én gang per prosess** (en instans per forespørsel ville avvise alle grants); med flere api-prosesser gjelder et grant bare i prosessen som utstedte det.
- Avslag gis med en intern årsakskode og revideres i hjemtenanten (`empire.*`), også for kallere som ikke er eieren. Mistenkt forfalskning, tyveri og gjenbruk, og et tilbakekalt sesjonsgrant eller en tilbakekalt enhet som viser et grant, gir i tillegg en `security_event` (grantets påstander tilskrives bare når utstedersignaturen stemmer). **Årsaken og hendelsen skal aldri til klienten** (del c), og varsling må kobles der. Ratebegrensning mangler (se §9.5).

### 9.3 Kilde -> signal (det som gjør et utstedt grant ugyldig med en gang)

| Autoritativ kilde | Epoke eller sjekk | Hendelser som slår ut ved neste `navigate` |
|---|---|---|
| `person_tenants.membership_epoch` og medlemsstatus/vindu | medlemskapsepoke + medlemskapssjekk | rolle, grenser, suspensjon, tilbakekall, utløp |
| `entity_security_tiers.tier_epoch` (etter avstemming) | tierepoke | eierens endring og tvungen heving (ny kapabilitet) |
| nyeste `authority_policies.version` + nyeste `org_lock_policies.version` + `organizations.security_tier_revision` (monoton teller for Company Lock-nivået) | policyepoke | ny authority- eller låsepolicy; endret Company Lock-nivå, også når det settes tilbake igjen |
| `empires.composition_epoch` + antall `org_lifecycle_events` | empireepoke | virksomhet lagt til eller fjernet, ethvert tilbakekall (ett `jti` eller alle), suspensjon og gjenåpning |
| `organizations.ownership_relation` / `lifecycle_state` | entitetstilstand | ekstern eller ikke aktiv virksomhet |
| `devices` og `session_grants` (hjemtenanten) | tilbakekallsflagg og presentatør | enhet tilbakekalt/nedgradert/rotert, sesjon tilbakekalt/utløpt; posture i `enforce` når gaten er gitt |
| nødbremsen | presentatør | aktiv brems nekter alt unntatt `list` og `revokeGrants` |

Det finnes ingen autoritativ risikoeskaleringskilde ennå; verifikatorens `risk_void_before_ms` er derfor alltid tom (aldri et påfunnet tidspunkt).

### 9.4 Lagring, flagg, aktivering og rollback

- Migrasjon 192 (`192_empire_sessions.sql`): `empires`, `empire_entities`, `empire_sessions` (ORG_OWNED, RLS FORCE), `UNIQUE (tenant_id, grant_id)` på `session_grants` og kolonnen `organizations.security_tier_revision` med en trigger (bare databasen øker den; en direkte skriving avvises). Sammensetningen slettes aldri (historikk), `composition_epoch` økes av en trigger i samme transaksjon; `empire_sessions` følger sesjonsgrantet og enheten ved opprydding.
- Navnet `empire_sessions` er MC-E2 sitt **grant-register** (engangspostene for navigasjonsbeviset). Det er det eneste empire-navnet konstitusjonsvakten for parallelle identitetsmodeller tillater, og tabellen er **ikke** en sesjons- eller identitetsmodell.
- `empire_entities.entity_tenant_id` har bevisst INGEN fremmednøkkel til `tenants` (avvik fra byggeordren): scope-FK-vakten krever `tenant_id` i alle nøkler mot en tabell med `tenant_id`-kolonne. Eksistens, virksomhetstype, medlemskap og eierforhold kontrolleres derfor av tjenesten ved hver innmelding, listing, utstedelse og verifisering.
- Flagg: ingen endring i del b. Tjenesten konstrueres ikke av noen, så flagg av og på gir samme atferd; kun skjema, sikkerhetskopiens tabelliste (`empires`, `empire_entities`) og slettingsplanen har de nye, tomme tabellene.
- Aktivering er ikke mulig i del b. Den hører til del c og er eierens beslutning (klasse D, forutsetningen i §6 gjelder fortsatt).
- Rollback: flagg av (ingenting å rulle tilbake i atferd); skjemaet er forover-only og kan stå.

### 9.5 Kjente grenser og NOT VERIFIED (del b)

Kjente grenser:
- Databasevaktene på `empire_sessions` er konsistenssperrer, ikke signaturverifisering: en kompromittert runtime med fri SQL kan skrive egne rader, men ikke lage en gyldig signatur.
- Uten `deviceTrust` (det finnes ingen sammensetning ennå) vurderes kun lagret `trust_state` og tilbakekall; posture og minimumsversjoner først når del c gir gaten (§9.7 pkt. 6).
- Tjenesten har ingen ratebegrensning og sender ingen varsler selv (del c): hvert avslått kall skriver 1-2 rader i hjemtenantens revisjonslogg, også fra kallere som ikke er eieren.
- Nødbremsen, nedgradert enhetstillit og suspendert hjemmedlemskap har ingen epoke: de stopper bare så lenge de varer. Oppheves de før grantet utløper, virker det igjen (høyst 5 minutter). Skal grantene dø, kall `revokeGrants` (virker også under nødbremsen).
- `list` krever verken step-up eller en bestemt autentiseringsstyrke utover det eierporten (`isOwner`) selv godtar (men betrodd enhet): den viser egne virksomheter med egnethet, nivå og restricted-finans-merke. Eksponeringen av den må vurderes i del c.
- Taket på 64 teller alle aktive oppføringer, også søppelrader som ikke kan inngå (f.eks. skrevet utenom tjenesten): de står i `list` med sperregrunn og opptar plass til eieren fjerner dem med `removeEntity`.
- Kjent grense (`DEFERRED`): databasen validerer ikke startverdien til `organizations.security_tier_revision` ved opprettelse. Bevisene sammenligner bare endringer, og etter opprettelsen kan telleren bare økes (av databasens trigger).

NOT VERIFIED:
- Ingen flyt gjennom `main.ts` (ingen ruter i del b): alt er testet mot ekte Postgres direkte mot tjenesten og portene.
- Ingen produksjonsimplementasjon av `EmpireAuthority` (eierautoritet, step-up, nødbrems); testene bruker de samme funksjonene som produksjonen skal kobles til.
- Ingen klient signerer besittelsesbevis ennå (testenhetens nøkkel er brukt); ytelse og samtidighet utover engangsforbruket er ikke målt.

### 9.6 Tester (del b)

`pnpm exec vitest run --maxWorkers=2 modules/empire-runtime/test modules/empire/test` (`wpmce2-schema-db`, `wpmce2-backup-restore`, `wpmce2-grant-db`, `wpmce2-ports-db`, `wpmce2-unit`).

### 9.7 Krav til del c (før den kan merges)

1. Autentiser med `SessionGrantService.verify` FØR tjenesten kalles: tjenestens presentatørkontroll er smalere (ingen kanal- og enhetstypebinding, org-binding eller Company Lock).
2. En flyttest gjennom `main.ts` med flagget PÅ, som feiler når koblingslinjen fjernes.
3. Én tjenesteinstans per prosess; `reason` og `security_event` aldri til klienten; varsling koblet.
4. Ratebegrensning (avslag og utstedelse), og helst avvisning av ikke-eiere før tjenesten.
5. Avslår `SessionGrantService.verify` en kaller som viser et grant (tilbakekalt sesjon eller enhetsnøkkel), skal del c lage samme `security_event` som tjenesten (ellers dekkes bare kappløpsvinduet), og hendelser fra andre enn eieren skal rate-begrenses.
6. Gi tjenesten SAMME `DeviceTrustGate` (`deviceTrust`, fra `deviceTrustOrExit` i `apps/api`) som `SessionGrantService` får, med en test gjennom `main.ts` som feiler når koblingen fjernes (`enforce`: en enhet uten innrullingsevidens nektes).
