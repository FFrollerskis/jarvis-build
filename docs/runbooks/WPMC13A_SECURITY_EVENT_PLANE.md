# WP-MC13a: Security Event Plane som bibliotek og lager, regelmotor, varsler og uavhengig varslingskanal (HF3 MC-13 del a)

**Status (2026-12-03): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES OG MED FAKE TRANSPORTER - IKKE KJØRT MOT NAS-en, INGEN EKTE SMS ELLER TELEGRAM-MELDING ER SENDT, INGENTING ER `VERIFIED`.**
Branch `claude/wp-mc13a-security-events`, etter fiks-runde 1 (to uavhengige reviews). Migrasjon **164** (skjema; redigert på stedet fordi den ikke er anvendt noe sted ennå); 165 er reservert til MC13b. Alt med bivirkninger er `DORMANT` bak flagget
`JARVIS_MC_SECEVENTS` (eksakt `true`); **flagg AV = main** (bevist av differensialtester). **Ingen produsent er koblet** (§10): flagget gir tabellene, recorderen, regelmotoren, utboks-sveipet og kanalen, men ingen hendelse skrives før en produsent kaller
`recorder.record(...)`. `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør, ingen ny pakke, ingen ny SDK (D-64 uberørt; kanalen går over de eksisterende SMS- og Telegram-adapterne). `HARD_EXTERNAL_BLOCKER`: ingen for selve byggingen; drift krever
en konto og en kontakt (§13). Forslag til nye D-/Q-/ledger-oppføringer står i §16 (denne grenen rører ikke de delte dokumentene). Statusord: LUKKET HER / PARTIAL / DEFERRED / NOT VERIFIED.

## 1. Oversikt

| Krav (kravkart) | Status | Kode | Test |
|---|---|---|---|
| SD1: normaliserte hendelser og deterministisk regelmotor | LUKKET HER (bibliotek og lager); produsentene er DEFERRED | `packages/contracts/src/security-event.ts`, `modules/core/src/security-events/rules.ts` | `wpmc13a-security-event`, `wpmc13a-rules`, `wpmc13a-scan-stability` |
| SD2: ni regler (§11.1) pluss hjelperegler | LUKKET HER som ren motor (produsentene DEFERRED) | `modules/core/src/security-events/rules.ts` | `wpmc13a-rules` |
| SD3: egne rate limits og gjentatt nekt som signal | PARTIAL: biblioteket er ferdig, ikke koblet i ruter | `modules/core/src/security-events/rate-limit.ts` | `wpmc13a-rate-limit` |
| SD4: incident-løkke og scopede bryterne | PARTIAL: typede intensjoner finnes; scopede kill/revoke er ikke bygget | `modules/core/src/security-events/alerts.ts` | `wpmc13a-recorder` |
| DV7: uavhengig varslingskanal, testet før produksjon | PARTIAL: port, adaptere og selvtest bygget; konto og kontakt er EXTERNAL; NOT VERIFIED mot ekte kanal | `modules/core/src/security-events/channel.ts`, `apps/api/src/security-alert-channel.ts` | `wpmc13a-channel`, `wpmc13a-security-channel` |
| Levering: lease, pause, høy alvor gis aldri opp, utsettelse er ikke et forsøk | LUKKET HER (mot embedded Postgres og fake sink; NOT VERIFIED mot ekte kanal) | `modules/core/src/security-events/delivery.ts`, `modules/core/src/security-events/alerts.ts`, `modules/core/src/security-events/recorder.ts` | `wpmc13a-delivery`, `wpmc13a-sink-budget`, `wpmc13a-starvation` |
| Autoritet for å anerkjenne og løse, tenantbinding og duplikatsti | LUKKET HER (autoritetens bevisprodusent er DEFERRED til hook-pakken) | `modules/core/src/security-events/triage.ts`, `modules/core/src/security-events/recorder.ts` | `wpmc13a-authority` |
| Lager (tenant-isolert, append-only) | LUKKET HER | `modules/core/src/db/migrations/164_security_event_plane.sql` | `wpmc13a-schema` |
| Flagg, oppstart, compose | LUKKET HER | `apps/api/src/mc-security-events.ts` | `wpmc13a-startup-wiring` |

## 2. Hva dette er (og ikke er)

- En **lukket, normalisert hendelsesmodell** (hvem, hvilken enhet, hva, hvor risikabelt, hvorfor, fra hvilken produsent, når, korrelasjon), en **deterministisk regelmotor** (data, ikke prompt; ingen modell, ingen embedding),
  et **lager** (`security_events` er append-only, `security_alerts` har en tilstandsmaskin håndhevet i databasen), en **recorder** (én tenant-transaksjon, idempotent, flomvern, levering etter commit med lease), et **rate-limit-bibliotek**
  og en **uavhengig varslingskanal** bak en port.
- Hendelsene er **projeksjoner og tillegg** til policy-journalen (migrasjon `108_policy_decision_journal.sql`, `modules/core/src/services/policy-audit-sink.ts`) og incident-livssyklusen (096-098, `docs/runbooks/INCIDENT_LIFECYCLE.md`),
  ikke et tredje, konkurrerende system. Ingenting her erstatter `audit_events`, `policy_decisions` eller `incidents`: en produsent melder en normalisert hendelse hit I TILLEGG til sin egen journal. Vakthunden (`modules/watchdog/src/watchdog.ts`)
  er en forbruker av intensjonen `health_alert`, ikke en konkurrent (§5).
- Det er **ikke** en modell, ikke en UI, ikke en SIEM-eksport, ikke en hash-kjede (MC13b), og ikke koblet til noen produsent (§10). Motoren UTFØRER ingenting selv: den gir intensjoner tilbake (§3.3).
- **D-64 (kjerne mot adapter):** modell, regler, lager, tilstandsmaskin og rate-limit-policy er `JARVIS_CANONICAL`. Kanalleverandøren (SMS, Telegram) og mottakerens konto er `EXTERNAL`: transport bak en port, aldri domenekjernen.
  Porten-og-adapter-grensen er akseptert (ingen ny leverandør); `CORE_DEPENDENCY_DECISION_REQUIRED=false`.

## 3. Modellen

### 3.1 Hendelsen (`SecurityEventSchema`, `.strict()`)

Felt: `schema_version` (1), `event_id` (UUID; idempotensnøkkelen), `scope` (`org` med `tenant_id`, eller `platform`), `actor` (`person`, `system` eller `service` pluss en ugjennomsiktig referanse, aldri et navn), `device_ref` (valgfri), `action`, `risk`
(`low`, `medium`, `high`, `critical`), `reason`, `source`, `occurred_at` (kanonisk UTC med millisekunder), `correlation_id` og en valgfri `detail` med LUKKEDE nøkler (tall, lukkede lister, trygge referanser; ingen fritekst).
Alle vokabularer er lukkede i `packages/contracts/src/security-event.ts`; databasens CHECK-lister speiler dem ordrett (en test sammenligner dem mot katalogen). En ukjent verdi avvises: den blir aldri en stille «annet».

`action` (20): `class_d.deny`, `class_d.replay`, `recovery.request`, `passkey.enroll`, `break_glass.start`, `break_glass.end`, `device.enroll`, `device.revoke`, `org.switch`, `tenant.escape_attempt`, `secret.resolution_anomaly`,
`finance.threshold`, `finance.new_payee`, `finance.cross_company`, `auth.login_failed`, `auth.step_up_failed`, `audit.checkpoint_failure`, `rate_limit.repeated_deny`, `plane.flood` og `plane.ack_undelivered`. De to siste lages KUN av recorderen selv
(flomvernet og revisjonssporet for en anerkjennelse før levering); en produsent som sender dem avvises (`reserved_action`), og de teller aldri mot flomtakene. `reason` har 31 maskinkoder, `source` 12 produsenter (`policy_gateway`, `device_authority`,
`org_session`, `connection_registry`, `secret_resolver`, `finance_gateway`, `identity_provider`, `break_glass`, `audit_verifier`, `watchdog`, `rate_limiter`, `security_event_plane`).

**Referanser har en kjørelengde-regel (A-L4):** `actor_ref`, `device_ref`, `correlation_id`, `detail.target_ref`, `acknowledged_by_ref` og `resolved_by_ref` kan ikke inneholde en sammenhengende rekke på 25 eller flere bokstaver og sifre, unntatt når HELE strengen er en
32-tegns hex-sporings-id (UUID-er har bindestreker og er kortere per rekke). Samme regel står i kontrakten og som CHECK i databasen (en test sammenligner dem vektor for vektor, kolonne for kolonne), så et token, en 64-tegns hex-hash eller en passfrase kan ikke gjemme seg i en «referanse».

**Hemmeligheter og personvern:** hvert felt skannes med den ENE hemmelighetsskanneren (`scanForSecrets`, `scanStructuredForSecrets`) FØR lagring; en treff avviser hendelsen (`secret_detected`, kode, aldri verdi). Det samme gjelder aktørreferansen i et
anerkjennelses- eller løsningsstempel. `actor_ref` og `device_ref` er interne, ugjennomsiktige id-er som `policy_decisions.person_id`: de er pseudonyme personopplysninger i klartekst, ført i `docs/security/PROCESSING_INVENTORY.md`. Mottakerens kontakt og
kanalnøkkel er ALDRI i databasen.

### 3.2 Varselet og tilstandsmaskinen

Tabellen `security_alerts` bærer regel, dedupe-nøkkel, alvor, antall, vindu, minimumsrespons (intensjonene), tilstand og et utboks-spor: `notified_at`, `notify_attempts` (FULLFØRTE forsøk), `notify_last_attempt_at`, `notify_last_error` (kun en kort kode),
`notify_lease_until` (leasen), `notify_next_attempt_at` (pausen etter et mislykket forsøk), `notify_deferred_count` (utsettelser: IKKE forsøk) og `notify_abandoned_at` (den synlige oppgivelsen, kun lavalvor).
Tilstanden er `open` -> `acknowledged` -> `resolved` (lineær, ingen vei tilbake, ingen sletting), håndhevet av triggeren `security_alerts_guard_trg` (også for administrator): `acknowledged` og `resolved` krever aktør og årsakskode
(`under_investigation`, `reviewed_benign`, `reviewed_confirmed`, `mitigated`, `false_positive`, `accepted_risk`, `duplicate`, `test_event`), og aktøren er ALLTID en `person` (CHECK på `acknowledged_by_kind` og `resolved_by_kind`; en `service` eller et `system` kan aldri
anerkjenne eller løse). `resolved` er uforanderlig, alvor/antall/vindusslutt/intensjoner kan bare gå OPP, identiteten (regel, nøkkel, første hendelse, vindusstart) er uforanderlig, og `notify_required` er AVLEDET av intensjonene. Triggeren holder også
leveringsbokholdet innenfor rimelige grenser (en kompromittert runtime-rolle kan ikke parkere et varsel): leasen høyst en time frem, pausen høyst to timer, siste forsøk ikke i fremtiden, tellere kan ikke senkes, og `notify_abandoned_at` kan ALDRI settes på et
`high`- eller `critical`-varsel (eller et varsel som allerede er levert). En partiell unik indeks `security_alerts_dedupe_uq` på (`tenant_id`, `dedupe_key`) for ikke-løste varsler gjør at samme situasjon aldri gir to varsler.
Strukturvakten (`wpmc13a-structure-guard`) pinner HVER skriving: én INSERT i `security_events`, og én INSERT og åtte UPDATE-setninger i `security_alerts` (upsert, anerkjenn, løs, claim, levert, feilet, utsatt, oppgitt) med kolonner og vilkår.

**ENABLE ALWAYS TRIGGER (A-I1):** alle seks triggerne (to på `security_events` pluss stempel, tre på `security_alerts`) er `ENABLE ALWAYS` (`pg_trigger.tgenabled = 'A'`), så `SET session_replication_role = replica` ikke lenger omgår dem (en administrator må gjøre synlig DDL,
`ALTER TABLE ... DISABLE TRIGGER`, for å fjerne dem). Konsekvenser for drift er beskrevet i §9.

### 3.3 Intensjoner (minimumsrespons)

Ni lukkede intensjoner: `rate_limit`, `notify_owner`, `notify_security_channel`, `pause_class_d`, `preserve_evidence`, `elevate_risk`, `session_review`, `deny_scope_mismatch`, `health_alert`. Motoren og recorderen UTFØRER dem ikke: de returneres til
produsenten (og de to varslingsintensjonene `notify_owner` og `notify_security_channel` går til `AlertSink`-porten). En intensjon kan bare utvides, aldri fjernes. En modell kan aldri skrive, endre eller undertrykke en hendelse, et varsel eller en intensjon.

## 4. Regeltabellen (HF3 §11.1 rad for rad, pluss §11.3 og hjelperegler)

Vinduet er HALVÅPENT: en hendelse med alder strengt UNDER vinduet er inne, alder lik vinduet er ute. Terskelen er «minst N». Terskelregler grupperes per tenant, tenant og aktør, eller tenant og rate-limit-klasse, og dedupe-nøkkelen er
`regel:gruppe:bucket` (ett varsel per vindu, ingen flom). Enkeltregler gir ett varsel per hendelse.

| Rad | Regel (`rule_id`) | Mater (`action`) | Terskel og vindu | Alvor (gulv) | Intensjoner |
|---|---|---|---|---|---|
| 1 | `class_d_repeated_deny` | `class_d.deny`, `class_d.replay` | 3 innen 10 min per tenant | high | `rate_limit`, `notify_owner`, `notify_security_channel`, `preserve_evidence` |
| 2 | `recovery_or_passkey` | `recovery.request`, `passkey.enroll` | hver hendelse | critical | `notify_security_channel`, `elevate_risk` |
| 3 | `break_glass` | `break_glass.start`, `break_glass.end` | hver hendelse | critical | `notify_owner`, `notify_security_channel`, `preserve_evidence`, `session_review` |
| 4 | `device_change` | `device.enroll`, `device.revoke` | hver hendelse | medium | `notify_owner` (+ `pause_class_d` ved innrulling med risiko high eller høyere) |
| 4 | `device_enrollment_burst` | `device.enroll` | 3 innen 60 min per tenant | high | `notify_owner`, `pause_class_d` |
| 5 | `org_switch_burst` | `org.switch` | 6 innen 10 min per aktør | medium | `notify_owner`, `elevate_risk`, `session_review` |
| 5 | `tenant_escape_attempt` | `tenant.escape_attempt` | hver hendelse | high | `notify_owner`, `elevate_risk`, `session_review` |
| 6 | `secret_resolution_anomaly` | `secret.resolution_anomaly` | hver hendelse | high | `notify_security_channel`, `deny_scope_mismatch` |
| 7 | `finance_signal` | `finance.threshold`, `finance.new_payee`, `finance.cross_company` | hver hendelse | high | `notify_owner`, `preserve_evidence`, `elevate_risk` |
| 8 | `auth_failures` | `auth.login_failed`, `auth.step_up_failed` | 5 innen 10 min per aktør | high | `rate_limit`, `notify_owner` (+ `pause_class_d` hvis et av forsøkene var step-up) |
| 9 | `audit_checkpoint_failure` | `audit.checkpoint_failure` | hver hendelse | critical | `notify_security_channel`, `health_alert` |
| §11.3 | `rate_limit_repeated_deny` | `rate_limit.repeated_deny` | 1 innen 60 min per rate-limit-klasse | medium | `rate_limit`, `notify_owner` |
| hjelp | `event_flood` | `plane.flood` | 1 innen 60 min per tenant og scope | high | `notify_owner`, `notify_security_channel`, `preserve_evidence` |
| hjelp | `alert_storm` | (laget av motoren: oppsummerer aktørgrupper utover grensen) | flere enn 5 aktørgrupper per regel, scope og vindu | high | `rate_limit`, `notify_owner`, `notify_security_channel`, `preserve_evidence` |
| hjelp | `unknown_event` | (laget av motoren ved ugyldig input) | - | high | `notify_security_channel`, `preserve_evidence`, `health_alert` |
| hjelp | `channel_failure` | (laget av recorderen når en levering feiler eller et høyt varsel står fast) | 1 per time per tenant | medium | `health_alert` |

- **Alvor kan bare løftes:** et varsel er minst regelens gulv, og hendelsenes egen risiko kan løfte det (høyeste i settet), aldri senke det.
- **Varselstorm (A-L7):** de to aktørgruppe-reglene (`org_switch_burst`, `auth_failures`) gir høyst `storm_group_limit` (standard 5, intervall 1 til 50) enkeltvarsler per regel, scope og vindu: de som krysset terskelen FØRST. Resten oppsummeres i ETT `alert_storm`-varsel
  (antallet er antall oppsummerte grupper), i stedet for ett varsel og én sending per aktør.
- **Effektiv tid (A-L5, B LOW 4):** terskelregler regner på `max(occurred_at, recorded_at - 5 min)`. En produsent kan dermed ikke dateres bakover forbi vinduet for å unngå terskelen: tre `class_d.deny` datert 11 minutter tilbake gir varsel når de lagres nå, og
  en hendelse datert seks døgn tilbake teller fra lagringstidspunktet minus fem minutter. `occurred_at` er likevel det som lagres og vises. En hendelse eldre enn 7 døgn eller mer enn 5 minutter frem i tid avvises (`occurred_at_out_of_range`). En rad som er gammel BÅDE
  etter produsentens tid og etter lagringstid teller ikke.
- **Konfigurasjon (`SecurityRuleConfig`):** kun vindu og terskel for de seks terskelreglene og `storm_group_limit`, og kun innenfor et intervall som aldri gjør en regel praktisk talt død: øvre terskelgrense, nedre vindusgrense OG forholdet terskel per tid (høyst fire ganger
  standardens; ellers `rate_too_weak`, så vindu 60 s med terskel 10 for klasse D avvises). `event_flood` har terskelen låst til 1 (flomveien lagrer alltid én markør per vindu; en høyere terskel ville gjort flomvarselet til unntaket). Det finnes ingen `enabled`-bryter
  og ingen vei til å senke alvor eller fjerne en intensjon. Ugyldig konfigurasjon er en oppstartsfeil (`SecurityRuleConfigError`), ikke et stille svakere regelsett.
- **Fail-closed:** en ukjent handling, en ugyldig form, en input som ikke er en liste, en ugyldig klokke, for mange hendelser (over 5000: de NYESTE beholdes, aldri en vilkårlig skjæring) eller en hendelse mer enn 5 minutter frem i tid gir et `unknown_event`-varsel (én per
  kode, scope og time), aldri en stille ignorering. En rad med ukjent handling i databasen (en nyere skriver eller en lempet CHECK) leses og gir også `unknown_event`.
- Motoren er ren: ingen klokke, tilfeldighet, I/O, async. To kjøringer med samme input gir byte-identisk resultat uansett rekkefølge (`wpmc13a-rules`, strukturvakt `wpmc13a-structure-guard`).

## 5. Recorderen og forholdet til journal, incident og vakthund

`SecurityEventRecorder.record(event, { boundTenantId, delivery, deliveryTimeoutMs })` (`modules/core/src/security-events/recorder.ts`):
1. sjekker valgene (`delivery_option_invalid`: modus er `deferred` eller `inline`, tidsgrensen er et heltall fra 100 ms til halve leasen) og **tenantbindingen (B MEDIUM-1, A-L1)**: `boundTenantId` er PÅKREVD og kommer fra kallerens transaksjonskontekst, aldri fra
   nyttelasten. Manglende eller utrygg binding gir `tenant_binding_missing`; en org-hendelse for en annen tenant, eller en plattformhendelse fra en annen tenant enn systemtenanten, gir `tenant_mismatch`. Ingenting lagres ved avvik;
2. validerer (Zod strict og hemmelighetsskanner), avviser med en KODE (`invalid_event`, `reserved_action`, `secret_detected`, `occurred_at_out_of_range`, `platform_scope_unavailable`, `event_id_conflict`), aldri en verdi;
3. åpner ÉN tenant-transaksjon (RLS) og tar en `pg_advisory_xact_lock` per tenant, så to samtidige hendelser som krysser en terskel gir NØYAKTIG ÉT varsel (og en annen tenants hendelser blokkeres aldri av låsen);
4. **duplikatsti (A-L3):** finnes `event_id` fra før, leses den LAGREDE raden: avvikende innhold i noe felt (handling, risiko, aktør, årsak, kilde, tidspunkt som øyeblikk, korrelasjon, enhet, detalj uavhengig av nøkkelrekkefølge) gir `event_id_conflict`, og en identisk
   replay gir `duplicate` med de EKSISTERENDE varslene (også et løst). En replay lager aldri et varsel og øker aldri et antall;
5. flomvern (`modules/core/src/security-events/flood.ts`): tak per handling (200 per time) og per tenant (1000 per time), pluss en reserve på 100 for høye og en egen reserve på 200 for kritiske (hardt tak 1300), regnet på databasens lagringstid og SEPARAT per scope (organisasjonens egne hendelser og plattformhendelser i
   systemtenanten har hvert sitt tak og hver sin markør). Overskridelsen lagres som ÉN deterministisk `plane.flood`-hendelse per (tenant, scope, vindu) og et `event_flood`-varsel som teller de undertrykte, ikke som tap. Reservene gjelder effektiv risiko: det høyeste av hendelsens egen
   risiko og alvorsgulvet til enkeltreglene den mates inn i (A-F3). **Hvert nivå har SIN reserve (NF-5):** høy-alvor-hendelser (hemmelighetsanomali, ny mottaker, tenant-escape) slippes inn forbi handlings- og tenanttaket til 1100, kritiske (gjenopprettingsforespørsel, break-glass, ny passkey, revisjonssjekkpunkt) til 1300. En flom av høy-alvor-hendelser kan dermed
   ikke bruke opp den siste kritiske delen (før NF-5 delte de to nivåene én reserve, så 20 lav pluss fem tenant-escape-forsøk fylte det harde taket og en gjenopprettingsforespørsel ble ikke lagret). Årsaken til en undertrykt høy-hendelse er `high_cap` (taket for høy-alvor), og `hard_cap` når også det harde taket er nådd. En hendelse som likevel
   undertrykkes får enkeltreglene sine evaluert, og INTENSJONENE deres (for eksempel `deny_scope_mismatch`, `elevate_risk`) returneres sammen med flom-intensjonene: en hendelse som ikke kunne lagres er aldri uten respons;
6. INSERT med `ON CONFLICT DO NOTHING`, henter et BEGRENSET vindu (indeksert, hardt tak), evaluerer reglene på effektiv tid og upserter varslene (monotont);
7. committer, og leverer FØRST ETTER commit (en melding om noe som ikke ble lagret er en løgn).

**Levering (leasemodellen; B HIGH-1, A-F1, A-F2, A-L6):** garantien er MINST ÉN GANG med lease, og høy alvor gis ALDRI opp.
- `delivery: "deferred"` (standard): `record()` venter ikke på kanalen. Utboksen (`security_alerts`) er sikkerhetsnettet, og et bakgrunnsforsøk startes etter commit (`flushDeliveries()` venter på dem i tester og kan kobles til nedstenging i hook-pakken; en sending som avbrytes av en nedstenging tas av sveipet når leasen er utløpt). `delivery: "inline"` venter på sendingen, med en tidsgrense
  (standard 10 s) som AVBRYTER sendingen via et `AbortSignal` som gis videre til selve leverandørkallet (ikke bare slutter å vente: ellers en dobbel sending når en treg leverandør svarer for sent).
- **Lease/claim:** før en sending tar recorderen leasen (`claimSecurityAlertDelivery`: ett atomisk UPDATE med vilkår, standard lease 2 minutter). Bare den som får raden sender: 32 samtidige hendelser mot ett varsel, to prosesser eller to samtidige sveip gir ÉN sending.
  En krasj etter claim gir en ny sending når leasen er utløpt (derfor «minst én gang»: en dobbel melding er bedre enn ingen).
- **Forsøk og pause:** `notify_attempts` teller kun FULLFØRTE forsøk (levert eller mislykket). Etter et mislykket forsøk settes pausen til min(60, 2^n) minutter (2, 4, 8, 16, 32, 60, 60 ...), og pausen gjelder ALLE forsøk, også de som starter i `record()` (12 hendelser mot ett varsel mens kanalen feiler
  gir ÉT forsøk, ikke åtte på sekunder). Feilkoden er en kort kode (en usikker kode erstattes av `delivery_failed`).
- **`delivery_rate_limited` er en UTSETTELSE, ikke et forsøk:** timebudsjettet (§6) avviste sendingen. Teller i `notify_deferred_count`, fjerner leasen, rører verken forsøksteller, pause, tak eller `channel_failure`; neste sveip prøver igjen når budsjettet er fritt.
- **Høy alvor gis aldri opp:** `high` og `critical` forsøkes til de er levert eller løst (pause høyst en time). Er et slikt varsel ikke levert etter 5 forsøk eller 30 minutter, melder sveipet det som `stalled` med intensjonen `health_alert` (og et `channel_failure`-varsel for
  situasjonen): aldri stillhet, aldri oppgivelse. **Lavalvor (`low`, `medium`) oppgis SYNLIG** etter høyst 8 forsøk eller 24 timer: `notify_abandoned_at` settes, saken telles som `abandoned` og gir `health_alert`. Databasen avviser oppgivelse av `high` og `critical`.
- **Sveipet (`dispatchPending`, hvert minutt):** samler kandidater fra alle tenants og sorterer globalt i alvorsrang (kritisk, høy, så resten), og INNEN samme rang går tenanten som har fått færrest varsler av rangen levert siste time først, så eldste varsel (rettferdig rekkefølge, NF-2: ren eldste-først ga hver frigjorte plass til støytenantenes backlog). Hva som er bevist om at en annen tenants første kritiske varsel kommer frem står i §6. Hver tenant gir høyst `limit` (standard 20, klemt til 1 til 200) kandidater.
  Tenantene er de oppgitte eller tenantkatalogen (høyst 1000: treffes taket, står `tenant_catalog_truncated` i sammendraget; paginering er PARTIAL, §15). En feil i én tenant stopper ikke de andre (`dispatch_<sqlstate>` i sammendraget).
- **Sammendraget** (`SecurityDeliverySummary`): `attempted`, `delivered`, `failed`, `deferred`, `abandoned`, `stalled`, `scheduled` (varsler overlatt til en bakgrunnslevering), `codes` (korte koder, aldri leverandørtekst) og `intents` (`health_alert` ved en feil, et fastlåst høyt varsel eller et oppgitt lavalvor-varsel; ikke ved utsettelser alene).
  En levert eller utsatt sending er ikke en feil. Et unntak fra `record()` betyr at INGENTING ble lagret (ingen stille drop); produsentene velger selv best-effort og egen incident.

**Anerkjenne og løse (fail-closed; B MEDIUM-1, A-L2):** `acknowledgeAlert` og `resolveAlert` krever (1) en PERSON som aktør (`actor_not_person` for en tjeneste eller et system, `invalid_actor` for en ugyldig aktør, `invalid_reason` for en ukjent årsakskode), (2) at en injisert
`SecurityAlertTriageAuthority` (`modules/core/src/security-events/triage.ts`) godkjenner et eierbevis og svarer med personen beviset gjelder, og (3) at denne personen ER aktøren. **Standard er NEKT ALT** (`not_authorized`; en godkjenner som kaster, svarer rart eller godkjenner en annen person er også en nekt).
Beviset er ugjennomsiktig for kjernen: produsenten av det (en signert enhetsøkt fra en eierkanal, samme mønster som klasse D-godkjenning) kobles i hook-pakken (§10). En token-lignende aktørreferanse avvises (`secret_detected`). Anerkjennes et IKKE-LEVERT `high`- eller `critical`-varsel, skrives
en egen revisjonshendelse (`plane.ack_undelivered`: risiko lik varselets alvor, årsak `other`, produsent `security_event_plane`, mål `alert`) i samme transaksjon, og leveringen STANSER IKKE: «sett» er ikke «levert», og sveipet sender fortsatt til varselet er levert (et anerkjent `medium`/`low`-varsel sendes ikke).
Resultatet er kontraktformen (`SecurityAlertSchema`); en overgang som ikke er lovlig gir `invalid_state` eller `not_found` (varselet er uendret).

**Forholdet til de eksisterende systemene:** policy-journalen (108) er fortsatt sannheten om policybeslutninger, `audit_events` om handlinger, `incidents` om hendelsesforløp. Security Event Plane er en normalisert, tenant-isolert projeksjon med varsling oppå.
Forbrukere av intensjonene (vakthund, incident-produsentene i `apps/api/src/incident-producers.ts`, klasse D-pipelinen) kobles i oppfølger-pakken; ingen av dem endres her.

## 6. Den uavhengige varslingskanalen (K6, DV7)

- **Port:** `IndependentAlertChannel` (`send` og `selfTest`; begge kaster aldri). `IndependentChannelAlertSink` gjør kanalen til en `AlertSink`. Kanalen er UAVHENGIG av org-tilkoblinger: mottaker og nøkler ligger UTENFOR tilkoblingsregisteret og leses fra
  MILJØET (`JARVIS_SECEVENTS_CHANNEL`, `JARVIS_SECEVENTS_RECIPIENT`, `JARVIS_SECEVENTS_SENDER`, `JARVIS_SECEVENTS_ACCOUNT`, `JARVIS_SECEVENTS_CREDENTIAL`) og deretter en hemmelighetsleverandør, PÅ NYTT ved hver sending
  (rotasjon virker uten omstart). En revokert eller kompromittert org-tilkobling kan ikke slå kanalen ut. Bruk en EGEN konto/bot for kanalen. Konfigurasjonsverdiene valideres mot de kjente formene (Twilio: konto-id og avsender; Telegram: bot-nøkkel og chat-id) før de brukes.
- **Kanalvalg (bygget):** `sms` (Twilio, via `TwilioSmsAdapter` i `modules/comms/src/adapters.ts`) og `telegram` (via `TelegramTransport` i `modules/tool-gateway/src/live-transports.ts`). Ingen ny leverandør, ingen ny SDK. E-post er IKKE bygget
  (det finnes ingen e-postadapter; en ekstern e-postleverandør er en egen beslutning, jf. Q-forslag i §16). Adapterne ligger i `apps/api/src/security-alert-channel.ts` (kjernen har ingen leverandørkode og ingen nettverk).
- **Meldingen** er en kort, FAST mal (alvor, type, tid, sporingsreferanse; ingen detaljer, ingen tenant, aktør, enhet eller id-er): `JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: 2026-12-03T06:00:00Z; ref: <12 hex>`.
  Sporingsreferansen er de 12 første hex-tegnene av sha256 over korrelasjons-id-en, ALDRI produsentens egen tekst (B LOW 3); eieren kan slå opp saken ved å hashe id-en. Ren GSM-7-ASCII, høyst 118 tegn (én SMS-del). Testvarselet har sin egen faste tekst og ber ikke om noen handling.
- **Verdier lekker aldri:** mottaker, avsender, konto og nøkkel holdes i `RedactedValue` (`[redacted]` i JSON, streng, mal-streng og `util.inspect`) og avdekkes kun i selve utsendelsen. Feil er KORTE KODER (`channel_not_configured`,
  `channel_config_invalid`, `channel_config_unavailable`, `channel_transport_missing`, `transport_rejected`, `transport_unreachable`, `transport_outcome_unknown`, `transport_error`, `message_invalid`, `delivery_rate_limited`); leverandørtekst,
  URL (Telegram har nøkkelen i stien) og mottaker forlater aldri adapteren.
- **Feilende kanal er aldri stille:** koden står i leveringssammendraget, `health_alert` kommer i intensjonene, et `channel_failure`-varsel opprettes, og varselet blir liggende i utboksen. **Levering minst én gang med lease:** et UKJENT utfall (5xx, tidsavbrudd, uleselig 2xx) er
  `transport_outcome_unknown` og prøves på nytt etter pausen; en dobbel melding er bedre enn ingen. Et `high`- eller `critical`-varsel gis aldri opp og leveres så snart kanalen fungerer (også om den ble satt opp ETTER at varselet oppsto); et `low`- eller `medium`-varsel kan oppgis synlig (§5).
- **Timebudsjett (alvorsbevisst og rettferdig):** grunnbudsjett 30 meldinger per time (tak for `low` og `medium`), pluss en reserve på 10 som kun `high` og `critical` kan bruke (tak 40), pluss en ekstra reserve på 10 som kun `critical` kan bruke (tak 50). Lavalvor kan aldri bruke en reserve.
  I tillegg har hver tenant et delbudsjett per klasse (10 per time for `low`/`medium`, 15 for `high`, 20 for `critical`): én tenants storm tar høyst sitt delbudsjett, og to tenants kan ikke tømme et tak alene (2 x 10 < 30, 2 x 15 < 40, 2 x 20 < 50). En avvisning er `delivery_rate_limited`: en UTSETTELSE (§5), aldri en feil og aldri et tap.
- **Første-varsel-reserve og rettferdighet mellom tenants (NF-2):** takene gjelder STØYENDE tenants. En tenant som ikke er støyende i klassen (høyst 2 forskjellige varsler av klassen lagt frem for sinken siste time) kan overskride klassetaket med inntil 10 kritiske og 5 høye plasser per time (egne puljer, delt av alle slike tenants, høyst 2 per tenant og klasse).
  Støyende tenants kan aldri bruke reserven, uansett hvor mange de er, og lavalvor bruker den aldri. Maks per time er derfor 50 + 10 + 5 = 65. Sveipet (§5) går i alvorsrang og, innen samme rang, i rekkefølgen færrest levert siste time først, så eldste varsel (en tenant med et langt backlog får ikke hver frigjorte plass).
  **Det som er bevist** (`wpmc13a-sink-budget` E: den ekte sinken i verst mulig rekkefølge, eldste først og det nye sist; `wpmc13a-fairness`: ekte Postgres, den ekte recorderen og den ekte sinken, virtuell klokke og sveip hvert minutt): et tenants FØRSTE kritiske (og høye) varsel i vinduet leveres i det første sveipet etter opprettelse (i testene allerede av bakgrunnsleveringen ved opprettelse, uten forsøk eller utsettelser),
  med 1, 2, 3, 10 og 100 støyende tenants (25 per time hver; 2 per minutt for de to første), med 1000 støyende tenants i den rene sinksimuleringen og med en tenantkatalog på 1000 tenants i sveipet. Før denne reserven var det kun bevist for ÉN støyende tenant: to støytenants på 25 kritiske per time hver tømte det kritiske taket og holdt et tredje tenants varsel ute (delta-review NF-2).
  **Grensen (ærlig):** reserven er 10 (kritisk) og 5 (høy) plasser per time. Bruker flere enn 10 (5) forskjellige tenants hver sin første plass i samme time (en kald start der mange tenants får sitt første kritiske varsel samtidig), må de neste vente til plasser utløper (utsatt, aldri tapt; høy og kritisk gis aldri opp). Støyende tenants kan altså aldri sulte en annen tenant, men en hendelse som rammer mange tenants samtidig kan bruke opp reserven.
  Regnskapet over «ny» og timebudsjettet ligger i minnet i api-prosessen (som rate-limit-telleren, §7): en omstart nullstiller dem. Sveipets `limit` per tenant må være minst 3 for at sinken skal se at en tenant er støyende (standard 20; hook-pakken må ikke senke den).
  Alle tallene er konfigurerbare med validerte grenser (1 til 10 000; reservene fra 0; første-varsler per tenant fra 1). En mislykket sending frigir plassen; et ukjent utfall beholder den, men høyst ÉN plass per varsel per vindu (NF-8: et leverandøravbrudd brenner ikke en ny plass per forsøk). Standardklokken er monoton, ikke veggklokken (NF-8: et hopp i systemtiden hverken holder plasser lenger eller gir ekstra rom).
- **Selvtest («kanalvalg testes før produksjon»):** `ops/nas/security-channel-selftest.sh status` (leser kun miljøet og leverandøren), `ops/nas/security-channel-selftest.sh send` (tørrkjøring) og `ops/nas/security-channel-selftest.sh send --confirm send-test` (sender ÉT fast testvarsel og skriver én JSON-linje med lukkede felt:
  `ok`, `kind`, `code`, `tested_at`, `source`; aldri innhold). Kommandoen kjører i `api`-tjenesten og trenger ingen databasetilgang. Selvtesten leser kanalen fra miljøet FØRST og deretter fra hemmelighetsleverandøren (Infisical via `INFISICAL_*`, som ikke trenger databasen); `source` sier hvilken
  kilde som ble testet (`env`, `secret_provider` eller `none`). Leverandør-kilden er testet med fakes, ikke mot en ekte leverandør (NOT VERIFIED). Resultatet lagres ikke i databasen (eieren tar vare på linjen i sin go-live-logg; en vedvarende historikk er DEFERRED).

## 7. Rate-limit-biblioteket (SD3)

`SecurityRateLimiter` (`modules/core/src/security-events/rate-limit.ts`) er et rent bibliotek med injiserbar monoton klokke, glidende halvåpent vindu og begrenset minne som feiler lukket (`capacity_exceeded`). Seks endepunktklasser med standarder
(grense per vindu, signalterskel): `org_switch` (20 per 60 s, 3), `recovery` (3 per time, 2), `passkey_enrollment` (5 per time, 3), `class_d` (10 per 10 min, 3), `connection_creation` (10 per time, 3), `secret_sensitive` (30 per 60 s, 5).
`denySignal` gjør gjentatt nekt til et signal, og `denySignalToSecurityEvent` gjør signalet til en `rate_limit.repeated_deny`-hendelse (regel `rate_limit_repeated_deny`).
- **Klokken er monoton:** standarden er `process.hrtime` (millisekunder siden prosessstart), aldri veggklokken. Et hopp i systemtiden (NTP, sommertid, manuell endring) fryser derfor ikke vinduer og gir ikke ekstra rom; en injisert klokke som går bakover gir aldri ekstra rom
  (telleren husker høyeste verdi), og en ikke-endelig verdi erstattes av standardklokken.
- **Kapasitet per klasse (B P-L1, P-L2):** høyst `maxKeys` samtidige nøkler PER KLASSE (en flom av nøkler i én klasse stenger aldri ute nye nøkler i en annen), utløpte oppføringer ryddes FØR en ny nøkkel avvises, og en full klasse uten utløpte oppføringer nekter en NY nøkkel (`capacity_exceeded`).
  En full klasse er SYNLIG: `stats()` har en teller per klasse, og det valgfrie kallet `onCapacity` (som hook-pakken kobler til intensjonen `health_alert`) får klassen, antall avviste og antall nøkler.
- **Ikke koblet i `apps/api/src/server.ts` eller noen rute** (hook-pakken), og telleren er per prosess i minnet (ikke delt mellom api og worker, nullstilles ved omstart): en ærlig begrensning, ikke en skjult.

## 8. Plattform-scope (valget)

Hendelser med `scope = platform` (hemmelighetsanomali, sjekkpunktfeil) lagres i eierens SYSTEMTENANT (kolonnen `scope` skiller dem fra organisasjonens egne, og flomvernet har et eget tak og en egen markør per scope). Det finnes bevisst INGEN global tabell runtime kan skrive og INGEN `SECURITY DEFINER`-funksjon.
Et ekte plattformplan med egen rolle er MC9 (DEFERRED). Uten konfigurert systemtenant avvises en plattformhendelse (`platform_scope_unavailable`), og en plattformhendelse godtas kun når `boundTenantId` er systemtenanten. RLS-isolasjonen er den samme som for enhver `ORG_OWNED`-tabell.
Plattformhendelser ligger altså i eierens primærtenant ved siden av organisasjonens egne (A-I2; DEFERRED til MC9, §15).

## 9. Flagg, utrulling og rollback

**Flagg:** `JARVIS_MC_SECEVENTS`. Kun den EKSAKTE verdien `true` slår på. Usatt, tom og `false` er AV. ALT ANNET (`TRUE`, `1`, ` true`) nekter oppstart (api avslutter med kode 1 og `security_events_flag_invalid`; verdien gjengis aldri).
Flagget leses i ÉN fil (`apps/api/src/mc-security-events.ts`, via `securityEventsFlagState`); `main.ts` har én import og én linje etter gateway-oppsettet; worker og `server.ts` er uendret. Compose, `infra/local/service-env.mjs` og `.env.example` videresender
flagget og de fem kanalvariablene (kun api; nøkkelen står aldri i en annen tjeneste).

**AV:** ingen databaselesing, ingen skriving, ingen timer, ingen logglinje, ingen kanal, ingen rute; recorderen er en frosset no-op-fasade som aldri berører databasen (differensialtest i `wpmc13a-startup-wiring`).

**PÅ:** (1) skjemavakt (fail closed): tabellene finnes og runtime-rollen har akkurat SELECT/INSERT på `security_events` og SELECT/INSERT/UPDATE på `security_alerts`; (2) recorder med den uavhengige kanalen; (3) én statuslinje
(`mc_security_events_enabled` med kanalstatus, aldri verdier; en kanal som ikke er klar stopper IKKE oppstarten, men gir `mc_security_events_channel_not_ready` med den faktiske garantien: høye og kritiske varsler gis aldri opp og sendes av sveipet så snart kanalen er satt opp, lavalvor kan oppgis synlig);
(4) utboks-sveip hvert minutt (`dispatchPending`; `unref`, overlapper aldri seg selv; én logglinje `security_outbox_sweep` med tellerne når noe skjedde). Uten produsenter er virkningen kun leselast (tenantlisten og noen få spørringer per tenant i minuttet).

**Rekkefølge for utrulling AV -> PÅ:**
1. Kjør migrasjon 164 (`migrate`-tjenesten; tillegg uten endring i eksisterende tabeller). Ta sikkerhetskopi som vanlig. Kontroller etterpå at alle seks triggere er ALWAYS (spørringen under).
2. Sett kanalvariablene i `.env` (eller hemmelighetsleverandøren): `JARVIS_SECEVENTS_CHANNEL` (`sms` eller `telegram`), mottaker, nøkkel og (SMS) avsender og konto-ID. Start `api` på nytt med flagget fortsatt AV.
3. Kjør `ops/nas/security-channel-selftest.sh status`, deretter `ops/nas/security-channel-selftest.sh send --confirm send-test`. Bekreft at testvarselet kom frem på mottakerens enhet. Ta vare på JSON-linjen.
4. Sett `JARVIS_MC_SECEVENTS=true` og start `api` på nytt. Kontroller loggen: `mc_security_events_enabled` med `channel: "configured"` og ingen `mc_security_events_channel_not_ready`.
5. Les `security_alerts` og `security_events` (tomme til en produsent kobles inn): `SELECT rule_id, severity, state, event_count, notify_attempts, notify_deferred_count, notify_abandoned_at, notify_last_error FROM security_alerts WHERE tenant_id = '<tenant>' AND state <> 'resolved' ORDER BY created_at DESC;`

**Rollback:** sett flagget til `false` (eller fjern det) og start `api` på nytt. Tabellene er tilleggstabeller og kan stå urørt (ingen skriving, ingen lesing). Det finnes ingen sletting: hendelser og varsler er
append-only evidens. Merk: med flagget AV håndheves ingenting av dette, og ingen varsler leveres; varsler som lå i utboksen blir liggende til flagget slås på igjen.

**ENABLE ALWAYS TRIGGER: konsekvenser for restore og replikering (A-I1).** Triggerne gjelder også når `session_replication_role = replica`. Det betyr:
- Kontroller etter hver migrasjon, restore eller reparasjon: `SELECT c.relname, t.tgname, t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname IN ('security_events', 'security_alerts') AND NOT t.tgisinternal ORDER BY 1, 2;` Alle seks skal ha `tgenabled = 'A'`.
- En full `pg_restore` (skjema og data) bevarer tilstanden: dumpen gjenskaper triggerne etter dataene med `ENABLE ALWAYS`. Fysisk replikering og `pg_basebackup` (WAL) er upåvirket (ingen triggere kjører).
- En DATA-ONLY restore med `--disable-triggers` slår triggerne av og på igjen i vanlig modus (`tgenabled = 'O'`): kjør da `ALTER TABLE security_events ENABLE ALWAYS TRIGGER security_events_no_update_delete;` og tilsvarende for `security_events_no_truncate`, `security_events_stamp_trg`,
  `security_alerts_guard_trg`, `security_alerts_no_delete` og `security_alerts_no_truncate`, og kontroller spørringen over. Uten `--disable-triggers` vil stempel-triggeren overskrive `recorded_at` med restore-tidspunktet og tilstandsvakten avvise varsler som ikke er `open`.
- Logisk replikering av disse tabellene til en abonnent støttes ikke uten videre: abonnentens apply-prosess kjører med replica-rollen, men ALWAYS-triggerne kjører likevel (stempelet ville satt `recorded_at` på nytt). Bruk fysisk replikering, eller en publisering som ikke bærer tabellene.

## 10. HOOK POINTS (oppfølger-pakken; ingenting er koblet her)

| Produsent | `action` | `source` | Hvor | Merknad |
|---|---|---|---|---|
| Klasse D: nekt og replay | `class_d.deny`, `class_d.replay` | `policy_gateway` | `modules/policy/src/policy-gateway.ts` (`finish()` og `PolicyAuditEvent`), journal-sinken `modules/core/src/services/policy-audit-sink.ts` | koble som tillegg til journalen, ikke i stedet |
| Enhetsinnrulling og -tilbakekalling | `device.enroll`, `device.revoke` | `device_authority` | `modules/core/src/services/device-enrollment-service.ts`, `modules/core/src/services/device-service.ts` | innrullingsflom gir `device_enrollment_burst` |
| Org-bytte og tenant-escape | `org.switch`, `tenant.escape_attempt` | `org_session` | MC3 (org-sesjoner; finnes ikke på denne basen) og `modules/core/src/services/identity-service.ts` | rate-limit-klassen `org_switch` |
| Opprettelse av tilkobling | `rate_limit.repeated_deny` (klassen `connection_creation`) | `connection_registry` | tilkoblingsregisteret i `modules/tool-gateway/src/gateway.ts` | rate-limit-biblioteket (§7) |
| Hemmelighetsløsning | `secret.resolution_anomaly` | `secret_resolver` | `modules/tool-gateway/src/gateway.ts` (hemmelighetsleverandørene og `credentialBinding`) | intensjon `deny_scope_mismatch` |
| Finans | `finance.threshold`, `finance.new_payee`, `finance.cross_company` | `finance_gateway` | `modules/tool-gateway/src/finance-class-d.ts` | MC10 |
| Innlogging og step-up | `auth.login_failed`, `auth.step_up_failed` | `identity_provider` | `apps/api/src/step-up.ts`, `apps/api/src/oidc-routes.ts`, autentiseringsrutene i `apps/api/src/server.ts` | |
| Gjenoppretting og passkey | `recovery.request`, `passkey.enroll` | `identity_provider` | MC4b (finnes ikke på denne basen) | |
| Break-glass | `break_glass.start`, `break_glass.end` | `break_glass` | `ops/break-glass/freeze-jarvis.sh`, `docs/runbooks/EV0_BREAK_GLASS.md` | |
| Revisjonssjekkpunkt | `audit.checkpoint_failure` | `audit_verifier` | MC13b | |
| Vakthund og helse | forbruker av `health_alert` | `watchdog` | `modules/watchdog/src/watchdog.ts`, `apps/api/src/watchdog-heartbeat.ts`, `apps/api/src/incident-producers.ts` | |

Hooken kaller `recorder.record(...)` fra `mcSecurityEventsOrExit`-runtime-et (i dag ikke bundet til en variabel i `main.ts`; hook-pakken binder det og flytter oppstartslinjen tidligere hvis `PolicyGateway` skal kobles). Hver hook velger best-effort
(feil logges og gir en egen incident) eller fail-closed for en gitt handling. De to reservert-planhendelsene (flom og revisjonssporet for anerkjennelse før levering, §3.1) lages av recorderen selv og står ikke her.

**Krav til hook-pakken (bindende for den som kobler produsentene):**
1. **Tenantbinding:** kall `record(event, { boundTenantId })` med tenanten fra transaksjonens RLS-kontekst, ALDRI fra nyttelasten eller fra `event.scope`. Et avvik avvises (`tenant_mismatch`), men bindingen må komme fra en kilde produsenten ikke kan forfalske.
2. **Leveringsmodus:** bruk `delivery: "deferred"` (standard) i forespørselsstier, så en treg kanal aldri bremser et kall. Bruk `inline` kun der kalleren trenger utfallet, og da med en tidsgrense. Utboks-sveipet er sikkerhetsnettet i begge tilfeller.
3. **Eierbevis for anerkjenning:** koble en `SecurityAlertTriageAuthority` som verifiserer en signert eierøkt (samme mønster som klasse D-godkjenning og `ownerStepUpDenial`) og svarer med personen beviset gjelder. Uten den nekter recorderen all anerkjenning og løsning. En tjeneste eller et system kan aldri anerkjenne.
4. **Aktør- og enhetsreferanser** er interne, ugjennomsiktige id-er (ingen navn, ingen e-post, ingen hash eller token: kjørelengde-regelen avviser dem).
5. **Plattformhendelser** sendes kun med `boundTenantId` lik systemtenanten; et ekte plattformplan er MC9.
6. **Rate-limit-biblioteket** kobles per endepunktklasse (§7), og `onCapacity` kobles til `health_alert`.

## 11. Sikkerhet og personvern

- **Ingen modell:** strukturvakten (`wpmc13a-structure-guard`) er AST-basert (TypeScript-kompilatorens parser, ingen ny avhengighet): den pinner NAVNGITTE importer per fil, forbyr modellgateway, LLM, embedding, leverandørkode, filsystem, nettverk, underprosess, dynamisk `import(`, `eval`, `Function(`, `globalThis`,
  `performance` og `getRandomValues` i kjernen (og klokke og tilfeldighet i de rene filene), og låser alle skrivestier (se §3.2: skjemakvalifiserte setninger som `UPDATE public.security_alerts` fanges også, ingen DELETE/TRUNCATE/DROP, ingen omgåelse). Kanalen i kjernen har ingen databasetilgang og ingen kobling til tilkoblingsregisteret.
- **Smalt barrel og kallsted-vakt:** de rå skrivefunksjonene (`upsertSecurityAlert`, `acknowledgeSecurityAlert`, `resolveSecurityAlert`, `claimSecurityAlertDelivery`, `markSecurityAlertNotified`, `markSecurityAlertNotifyFailed`, `deferSecurityAlertDelivery`, `abandonStaleSecurityAlerts`, `insertSecurityEvent`) eksporteres IKKE fra `modules/core/src/index.ts`;
  kun `recorder.ts` importerer dem (kallsted-vakten), og barrelen eksporterer typer, recorderen, autoritetsporten og lesefunksjoner.
- **Ingen hemmeligheter:** hendelser, stempel-aktører og nøkler skannes; kanalens verdier er `RedactedValue`; feil er koder. Sink-vaktene K7e/K7f er klassifisert (`modules/core/test/fixtures/secret-sink-baseline.json`).
- **Tenant-isolasjon:** begge tabellene er `ORG_OWNED` (MC8a), RLS `ENABLE` og `FORCE` med én tenant-policy og `WITH CHECK`, minimale rettigheter til `jarvis_app`, og triggerfunksjoner med låst `search_path` (WP-SHADOW1).
- **Sletting:** ingen automatisk sletting. Tabellene er ført som `APPEND_ONLY_EVIDENCE` i erasure-baselinen (`modules/erasure/test/d395-erasure-coverage.test.ts`): et gjeldsregister, ikke en løsning. Oppbevaringsfrist, hash-kjede og signerte sjekkpunkter er MC13b.
- **Klient-visninger:** `securityEventClientView` og `securityAlertClientView` gir en klientsikker projeksjon (`alert_ref`-håndtak, ingen interne id-er).

## 12. Tester og verifisering

```
pnpm exec vitest run packages/contracts/test/wpmc13a-security-event.test.ts modules/core/test/wpmc13a-rules.test.ts modules/core/test/wpmc13a-flood.test.ts modules/core/test/wpmc13a-bounds.test.ts modules/core/test/wpmc13a-scan-stability.test.ts modules/core/test/wpmc13a-rate-limit.test.ts modules/core/test/wpmc13a-channel.test.ts modules/core/test/wpmc13a-structure-guard.test.ts modules/core/test/wpmc13a-runbook.test.ts
pnpm exec vitest run modules/core/test/wpmc13a-schema.test.ts modules/core/test/wpmc13a-recorder.test.ts modules/core/test/wpmc13a-authority.test.ts modules/core/test/wpmc13a-delivery.test.ts modules/core/test/wpmc13a-sink-budget.test.ts modules/core/test/wpmc13a-starvation.test.ts modules/core/test/wpmc13a-store.test.ts modules/core/test/wpmc13a-store-insert.test.ts modules/core/test/wpmc13a-gaps.test.ts modules/core/test/wpmc13a-channel-recorder.test.ts apps/api/test/wpmc13a-security-channel.test.ts apps/api/test/wpmc13a-startup-wiring.test.ts apps/api/test/wpmc13a-startup-platform.test.ts ops/nas/test/wpmc13a-security-channel-selftest.test.mjs
pnpm check:schema-classes
node --experimental-transform-types packages/contracts/scripts/program-index.ts report
```

DB-testene krever embedded Postgres (kjør som en vanlig bruker, ikke root). Ingen test bruker nettverk: kanalen testes med fake transporter og med en stubbet `fetch` som kjører de EKSISTERENDE adapterne. Leveringsmodellen er bevist med sult- og storm-scenarioene fra begge reviewene
(`wpmc13a-starvation`: tretti lavalvor-varsler og en storm av innloggingsfeil fra én tenant mot et kritisk varsel i en annen; `wpmc13a-delivery`: lease, pause, utsettelse og avbrudd; `wpmc13a-sink-budget`: tak og delbudsjett; `wpmc13a-authority`: binding, autoritet, duplikatsti, effektiv tid og sveipets grenser;
`wpmc13a-store` og `wpmc13a-store-insert`: lagerfunksjonene direkte; `wpmc13a-startup-platform`: systemtenanten fra oppstarten når recorderen; `wpmc13a-gaps` og `wpmc13a-bounds`: hull som mutantkjøringen avdekket: skjemahull, grenser per felt og nøkkelkollisjon). Mutantkjøringene (reviewernes lister og egne) kjøres med et mutasjonsskript som bytter ett uttrykk om gangen i det ekte treet og krever en ekte assertion-feil for å regne en mutant som drept.

## 13. Eierhandlinger (NAS) og eksterne forutsetninger

1. Opprett en konto og en kontakt for kanalen (EXTERNAL): en SMS-konto med et eget avsendernummer, eller en egen Telegram-bot og chat. Bruk ikke den samme kontoen som en org-tilkobling bruker.
2. Legg verdiene i `.env` (`JARVIS_SECEVENTS_*`) eller hemmelighetsleverandøren. Kjør selvtesten (§9) og bekreft mottak på en enhet eieren kontrollerer.
3. Beslutt terskler, budsjetter og mottaker (Q-forslag i §16) før flagget slås på i produksjon.
4. Slå på flagget først når oppfølger-pakken kobler produsentene (ellers gir flagget kun tomme tabeller og en kanal som ikke brukes).

## 14. NOT VERIFIED

Ingenting er kjørt mot NAS-en, mot en ekte SMS- eller Telegram-leverandør, mot en ekte hemmelighetsleverandør eller med flagget PÅ i en kjørende container. Meldingsmalens lengde (118 tegn) og tegnsett er regnet og testet, men ikke sett levert som én SMS-del.
Twilio- og Telegram-svarformene er forutsatt fra de eksisterende adapterne (som selv har egne UVERIFISERT-merknader). Embedded Postgres 16 i testene er ikke NAS-ens Postgres. Ytelse under reell last er ikke målt. Leasemodellen er bevist mot embedded Postgres med en fake sink
(deterministiske porter, ikke klokkeavhengige); latens, tidsavbrudd og dobbel sending mot en ekte leverandør er ikke observert. `ENABLE ALWAYS TRIGGER`-konsekvensene for restore og replikering i §9 er utledet fra PostgreSQL-dokumentasjonen og katalogtester, ikke kjørt som en ekte `pg_restore` eller replikering.

## 15. DEFERRED og PARTIAL (ærlig liste)

- **Produsent-hooks** og kobling av rate-limit-biblioteket i rutene (§10), UI og eier-CLI for å anerkjenne/løse varsler (`recorder.acknowledgeAlert` og `resolveAlert` finnes som API, og nekter alt til en autoritet er koblet). Recorder-runtime er ubundet i `main.ts`; hook-pakken binder den.
- **A-I2 (DEFERRED, MC9):** plattformhendelser ligger i eierens primærtenant (kolonnen `scope` skiller dem), ikke i et eget plattformplan med egen rolle.
- **A-I3 (DEFERRED):** databasen sjekker `detail`-nøkler og størrelse, ikke verdier; kontrakten håndhever verdiene (og en test låser at kontrakt og CHECK har de samme ti nøklene).
- **A-I4 (PARTIAL):** tenantkatalogfunksjonen gir høyst 1000 tenants og har ingen markør; sveipet bruker 1000 og melder `tenant_catalog_truncated` når taket treffes (aldri stille). Ekte paginering krever en ny katalogfunksjon (egen migrasjon, MC13b eller senere).
- **A-I5 (DEFERRED):** ingen re-varsling når et åpent varsel eskalerer (alvor eller intensjoner opp) i samme vindu; neste vindu gir nytt varsel. Et høyt varsel som ikke er levert gis ikke opp, og et lavalvor-varsel som er oppgitt (`notify_abandoned_at`) kan ikke armeres på nytt uten at alvoret løftes (et oppgradert varsel gjenopptar leveringen).
- **B-INFO3 (DEFERRED):** regeldesign: `auth_failures` teller per aktør (en distribuert angriper mot mange kontoer gir mange små grupper, oppsummert av `alert_storm`), og `class_d.replay` alene er ikke en egen regel.
- **B-INFO6 (DEFERRED):** navnerom for hemmelighetsleverandør og plattformhvelv før tilkoblingsregisteret kan velge `secret_ref`.
- **B-INFO7 (bevisst, DEFERRED å endre):** utgående varsel går direkte fra api via `guardedFetch` uten ToolGateway, for uavhengighet fra org-tilkoblinger (D-C, §16).
- MC13b: hash-kjede, signerte sjekkpunkter, retensjon, eksport (SIEM); ekte plattformplan (MC9); sletting av hendelser (erasure-gjeld).
- Kun ÉN kontakt for hele installasjonen (ikke per organisasjon); e-post som kanal; vedvarende selvtest-historikk; selvtest av hemmelighetsleverandør-kilden mot en ekte leverandør.
- Rate-limit-telleren er per prosess i minnet. Et varsel er per tenant; en oversikt på tvers av organisasjoner finnes ikke.

## 16. Forslag til beslutninger, åpne spørsmål og ledger/matrise (ikke ført i de delte dokumentene)

**Beslutningsforslag (D):**
- **D-A (grense):** Security Event Plane (lager, regelmotor, tilstandsmaskin, rate-limit-policy) er `JARVIS_CANONICAL`; kanalleverandør og mottakerens konto er `EXTERNAL` bak en port. `CORE_DEPENDENCY_DECISION_REQUIRED=false`. Begrunnelse: D-64.
- **D-B (plattform-scope):** plattformhendelser lagres i eierens systemtenant med `scope = platform` til MC9; ingen global tabell, ingen `SECURITY DEFINER`.
- **D-C (kanal):** den uavhengige kanalen leser mottaker og nøkkel fra miljø og deretter hemmelighetsleverandør, aldri fra tilkoblingsregisteret; én fast korthetsmal med en hash-basert sporingsreferanse; levering minst én gang med lease (en dobbel melding foretrekkes over ingen); `transport_outcome_unknown`
  er en synlig feil; alvorsbevisst timebudsjett med delbudsjett per tenant. **Det utgående varselet går bevisst direkte fra api via `guardedFetch` uten ToolGateway** (B-INFO7): kanalen skal være uavhengig av tilkoblingsregisteret og verktøyporten som en kompromittert org-tilkobling kunne slå ut.
- **D-D (fail-closed):** ukjent eller ugyldig hendelse gir et `unknown_event`-varsel; et ugyldig flagg nekter oppstart; terskler kan ikke settes utenfor intervaller (eller forhold) som gjør en regel død.
- **D-E (leveringsmodell):** utboks med lease og claim; forsøk teller kun fullførte sendinger; `delivery_rate_limited` er en utsettelse; høy og kritisk alvor gis aldri opp (synlig `health_alert` når de står fast); lavalvor oppgis synlig; sveipet går i alvorsrang på tvers av tenants; `record()` er `deferred` som standard.
- **D-F (autoritet):** å anerkjenne og løse er fail-closed bak `SecurityAlertTriageAuthority` (standard nekt alt), kun en person, med et eierbevis hook-pakken produserer; en anerkjennelse før levering av et høyt eller kritisk varsel er en revisjonshendelse og stanser ikke leveringen.
- **D-G (tenantbinding):** `record(event, { boundTenantId })` er påkrevd; tenanten kommer fra transaksjonskonteksten, aldri fra nyttelasten.

**Åpne spørsmål (Q):**
- **Q-terskler:** er standardene riktige (3 per 10 min klasse D, 3 per time innrulling, 6 per 10 min org-bytte, 5 per 10 min innlogging), og skal intervallene i §4 endres? Er `storm_group_limit` 5 riktig?
- **Q-budsjett:** er grunnbudsjettet 30 per time, reservene 10 og 10 og delbudsjettene 10/20/25 per tenant riktige for eierens telefon, og skal de kunne settes per installasjon?
- **Q-lease:** er leasen på 2 minutter, tidsgrensen på 10 sekunder, taket på 8 forsøk og 24 timer for lavalvor og fastlåst-grensene (5 forsøk, 30 minutter) riktige?
- **Q-mottaker:** hvem er «eierens recovery-kontakt» når flere organisasjoner kommer, én kontakt for installasjonen eller én per organisasjon?
- **Q-kanalvalg:** SMS (Twilio) eller Telegram som primær; skal e-post bygges (krever en ny adapter og en leverandørbeslutning etter D-64)?
- **Q-eskalering:** skal et eskalert varsel re-varsles, og skal et oppgitt lavalvor-varsel kunne armeres på nytt (krever en kontraktendring)?
- **Q-oppbevaring:** frist og sletting av hendelser (APPEND_ONLY_EVIDENCE-gjelden) i MC13b.

**Ledger og matrise:** SD1 og SD2: CODE_FIXED (bibliotek, lager og motor; NOT VERIFIED; produsentene DEFERRED til hook-pakken). SD3: PARTIAL (biblioteket ferdig, ikke koblet). SD4: PARTIAL (typede intensjoner; scopede kill/revoke ikke bygget).
DV7: PARTIAL (port, adaptere og selvtest bygget; EXTERNAL konto og kontakt; NOT VERIFIED mot ekte kanal). Programindeksen har skjerven `core.security-events` (kontrakt, tabeller, migrasjon 164, `pending_work` for hook-pakken og MC13b).
