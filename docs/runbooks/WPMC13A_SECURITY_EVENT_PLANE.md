# WP-MC13a: Security Event Plane som bibliotek og lager, regelmotor, varsler og uavhengig varslingskanal (HF3 MC-13 del a)

**Status (2026-12-03): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES OG MED FAKE TRANSPORTER - IKKE KJØRT MOT NAS-en, INGEN EKTE SMS ELLER TELEGRAM-MELDING ER SENDT, INGENTING ER `VERIFIED`.**
Branch `claude/wp-mc13a-security-events`. Migrasjon **164** (skjema); 165 er reservert til MC13b. Alt med bivirkninger er `DORMANT` bak flagget `JARVIS_MC_SECEVENTS` (eksakt `true`); **flagg AV = main**
(bevist av differensialtester). **Ingen produsent er koblet** (§10): flagget gir tabellene, recorderen, regelmotoren, utboks-sveipet og kanalen, men ingen hendelse skrives før en produsent kaller `recorder.record(...)`.
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør, ingen ny pakke, ingen ny SDK (D-64 uberørt; kanalen går over de eksisterende SMS- og Telegram-adapterne). `HARD_EXTERNAL_BLOCKER`: ingen for selve byggingen; drift krever en konto og en kontakt (§13).
Forslag til nye D-/Q-/ledger-oppføringer står i §16 (denne grenen rører ikke de delte dokumentene). Statusord: LUKKET HER / PARTIAL / DEFERRED / NOT VERIFIED.

## 1. Oversikt

| Krav (kravkart) | Status | Kode | Test |
|---|---|---|---|
| SD1: normaliserte hendelser og deterministisk regelmotor | LUKKET HER (bibliotek og lager); produsentene er DEFERRED | `packages/contracts/src/security-event.ts`, `modules/core/src/security-events/rules.ts` | `wpmc13a-security-event`, `wpmc13a-rules`, `wpmc13a-scan-stability` |
| SD2: ni regler (§11.1) pluss hjelperegler | LUKKET HER som ren motor (produsentene DEFERRED) | `modules/core/src/security-events/rules.ts` | `wpmc13a-rules` |
| SD3: egne rate limits og gjentatt nekt som signal | PARTIAL: biblioteket er ferdig, ikke koblet i ruter | `modules/core/src/security-events/rate-limit.ts` | `wpmc13a-rate-limit` |
| SD4: incident-løkke og scopede bryterne | PARTIAL: typede intensjoner finnes; scopede kill/revoke er ikke bygget | `modules/core/src/security-events/alerts.ts` | `wpmc13a-recorder` |
| DV7: uavhengig varslingskanal, testet før produksjon | PARTIAL: port, adaptere og selvtest bygget; konto og kontakt er EXTERNAL; NOT VERIFIED mot ekte kanal | `modules/core/src/security-events/channel.ts`, `apps/api/src/security-alert-channel.ts` | `wpmc13a-channel`, `wpmc13a-security-channel` |
| Lager (tenant-isolert, append-only) | LUKKET HER | `modules/core/src/db/migrations/164_security_event_plane.sql` | `wpmc13a-schema` |
| Flagg, oppstart, compose | LUKKET HER | `apps/api/src/mc-security-events.ts` | `wpmc13a-startup-wiring` |

## 2. Hva dette er (og ikke er)

- En **lukket, normalisert hendelsesmodell** (hvem, hvilken enhet, hva, hvor risikabelt, hvorfor, fra hvilken produsent, når, korrelasjon), en **deterministisk regelmotor** (data, ikke prompt; ingen modell, ingen embedding),
  et **lager** (`security_events` er append-only, `security_alerts` har en tilstandsmaskin håndhevet i databasen), en **recorder** (én tenant-transaksjon, idempotent, flomvern, levering etter commit), et **rate-limit-bibliotek**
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

`action` (19): `class_d.deny`, `class_d.replay`, `recovery.request`, `passkey.enroll`, `break_glass.start`, `break_glass.end`, `device.enroll`, `device.revoke`, `org.switch`, `tenant.escape_attempt`, `secret.resolution_anomaly`,
`finance.threshold`, `finance.new_payee`, `finance.cross_company`, `auth.login_failed`, `auth.step_up_failed`, `audit.checkpoint_failure`, `rate_limit.repeated_deny` og `plane.flood`. Den siste lages KUN av recorderen selv (flomvernet);
en produsent som sender den avvises (`reserved_action`). `reason` har 31 maskinkoder, `source` 12 produsenter (`policy_gateway`, `device_authority`, `org_session`, `connection_registry`, `secret_resolver`, `finance_gateway`,
`identity_provider`, `break_glass`, `audit_verifier`, `watchdog`, `rate_limiter`, `security_event_plane`).

**Hemmeligheter og personvern:** hvert felt skannes med den ENE hemmelighetsskanneren (`scanForSecrets`, `scanStructuredForSecrets`) FØR lagring; en treff avviser hendelsen (`secret_detected`, kode, aldri verdi). `actor_ref` og `device_ref` er interne,
ugjennomsiktige id-er som `policy_decisions.person_id`: de er pseudonyme personopplysninger i klartekst, ført i `docs/security/PROCESSING_INVENTORY.md`. Mottakerens kontakt og kanalnøkkel er ALDRI i databasen.

### 3.2 Varselet og tilstandsmaskinen

Tabellen `security_alerts` bærer regel, dedupe-nøkkel, alvor, antall, vindu, minimumsrespons (intensjonene), tilstand og et utboks-spor (`notified_at`, `notify_attempts`, `notify_last_attempt_at`, `notify_last_error`).
Tilstanden er `open` -> `acknowledged` -> `resolved` (lineær, ingen vei tilbake, ingen sletting), håndhevet av triggeren `security_alerts_guard_trg` (også for administrator): `acknowledged` og `resolved` krever aktør og årsakskode
(`under_investigation`, `reviewed_benign`, `reviewed_confirmed`, `mitigated`, `false_positive`, `accepted_risk`, `duplicate`, `test_event`), `resolved` er uforanderlig, alvor/antall/vindusslutt/intensjoner kan bare gå OPP, identiteten
(regel, nøkkel, første hendelse, vindusstart) er uforanderlig, og `notify_required` er AVLEDET av intensjonene. En partiell unik indeks `security_alerts_dedupe_uq` på (`tenant_id`, `dedupe_key`) for ikke-løste varsler gjør at samme
situasjon aldri gir to varsler. Kun `acknowledgeSecurityAlert` og `resolveSecurityAlert` (`modules/core/src/security-events/alerts.ts`) setter `state`; strukturvakten (`wpmc13a-structure-guard`) pinner alle fem UPDATE-setningene.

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
| hjelp | `event_flood` | `plane.flood` | 1 innen 60 min per tenant | high | `notify_owner`, `notify_security_channel`, `preserve_evidence` |
| hjelp | `unknown_event` | (laget av motoren ved ugyldig input) | - | high | `notify_security_channel`, `preserve_evidence`, `health_alert` |
| hjelp | `channel_failure` | (laget av recorderen når en levering feiler) | 1 per time per tenant | medium | `health_alert` |

- **Alvor kan bare løftes:** et varsel er minst regelens gulv, og hendelsenes egen risiko kan løfte det (høyeste i settet), aldri senke det.
- **Konfigurasjon (`SecurityRuleConfig`):** kun vindu og terskel for de seks terskelreglene, og kun innenfor et intervall som aldri gjør en regel praktisk talt død (øvre terskelgrense, nedre vindusgrense). Det finnes ingen `enabled`-bryter og
  ingen vei til å senke alvor eller fjerne en intensjon. Ugyldig konfigurasjon er en oppstartsfeil (`SecurityRuleConfigError`), ikke et stille svakere regelsett.
- **Fail-closed:** en ukjent handling, en ugyldig form, en input som ikke er en liste, en ugyldig klokke, for mange hendelser (over 5000) eller en hendelse mer enn 5 minutter frem i tid gir et `unknown_event`-varsel (én per kode, scope og time),
  aldri en stille ignorering. En rad med ukjent handling i databasen (en nyere skriver eller en lempet CHECK) leses og gir også `unknown_event`.
- Motoren er ren: ingen klokke, tilfeldighet, I/O, async. To kjøringer med samme input gir byte-identisk resultat uansett rekkefølge (`wpmc13a-rules`, strukturvakt `wpmc13a-structure-guard`).

## 5. Recorderen og forholdet til journal, incident og vakthund

`SecurityEventRecorder.record(event)` (`modules/core/src/security-events/recorder.ts`):
1. validerer (Zod strict og hemmelighetsskanner), avviser med en KODE (`invalid_event`, `reserved_action`, `secret_detected`, `occurred_at_out_of_range`, `platform_scope_unavailable`), aldri en verdi;
2. åpner ÉN tenant-transaksjon (RLS) og tar en `pg_advisory_xact_lock` per tenant, så to samtidige hendelser som krysser en terskel gir NØYAKTIG ÉT varsel;
3. flomvern (`modules/core/src/security-events/flood.ts`): tak per handling (200 per time) og per tenant (1000 per time), pluss en reserve på 200 for kritiske; overskridelsen lagres som ÉN deterministisk `plane.flood`-hendelse per vindu og et
   `event_flood`-varsel som teller de undertrykte, ikke som tap. Reserven gjelder effektiv risiko (hendelsens egen risiko løftet til alvorsgulvet til enkeltreglene den mates inn i), så en produsent kan ikke gjøre en gjenopprettingsforespørsel utsatt for støy;
4. INSERT med `ON CONFLICT DO NOTHING` (samme `event_id` to ganger gir ÉN rad og resultatet `duplicate`), henter et BEGRENSET vindu (indeksert, hardt tak), evaluerer reglene og upserter varslene (monotont);
5. committer, og leverer FØRST ETTER commit via `AlertSink` med tidsavbrudd (en melding om noe som ikke ble lagret er en løgn);
6. en feilet levering gir kort feilkode i resultatet, intensjonen `health_alert`, et `channel_failure`-varsel og et utboks-spor som `dispatchPending` plukker opp (eksponentiell pause, 2 i n-te minutter, høyst en time, høyst 8 forsøk).

Resultatet har `status` (`recorded`, `duplicate`, `flooded`, `disabled`), varselreferanser, unionen av intensjoner og en leveringssammenfatning. Et unntak betyr at INGENTING ble lagret (ingen stille drop); produsentene velger selv best-effort og egen incident.

**Forholdet til de eksisterende systemene:** policy-journalen (108) er fortsatt sannheten om policybeslutninger, `audit_events` om handlinger, `incidents` om hendelsesforløp. Security Event Plane er en normalisert, tenant-isolert projeksjon med varsling oppå.
Forbrukere av intensjonene (vakthund, incident-produsentene i `apps/api/src/incident-producers.ts`, klasse D-pipelinen) kobles i oppfølger-pakken; ingen av dem endres her.

## 6. Den uavhengige varslingskanalen (K6, DV7)

- **Port:** `IndependentAlertChannel` (`send` og `selfTest`; begge kaster aldri). `IndependentChannelAlertSink` gjør kanalen til en `AlertSink`. Kanalen er UAVHENGIG av org-tilkoblinger: mottaker og nøkler ligger UTENFOR tilkoblingsregisteret og leses fra
  MILJØET (`JARVIS_SECEVENTS_CHANNEL`, `JARVIS_SECEVENTS_RECIPIENT`, `JARVIS_SECEVENTS_SENDER`, `JARVIS_SECEVENTS_ACCOUNT`, `JARVIS_SECEVENTS_CREDENTIAL`) og deretter en hemmelighetsleverandør, PÅ NYTT ved hver sending
  (rotasjon virker uten omstart). En revokert eller kompromittert org-tilkobling kan ikke slå kanalen ut. Bruk en EGEN konto/bot for kanalen.
- **Kanalvalg (bygget):** `sms` (Twilio, via `TwilioSmsAdapter` i `modules/comms/src/adapters.ts`) og `telegram` (via `TelegramTransport` i `modules/tool-gateway/src/live-transports.ts`). Ingen ny leverandør, ingen ny SDK. E-post er IKKE bygget
  (det finnes ingen e-postadapter; en ekstern e-postleverandør er en egen beslutning, jf. Q-forslag i §16). Adapterne ligger i `apps/api/src/security-alert-channel.ts` (kjernen har ingen leverandørkode og ingen nettverk).
- **Meldingen** er en kort, FAST mal (alvor, type, tid, korrelasjons-id; ingen detaljer, ingen tenant, aktør, enhet eller id-er): `JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: 2026-12-03T06:00:00Z; ref: <korrelasjons-id>`.
  Ren GSM-7-ASCII, høyst 154 tegn (én SMS-del). Testvarselet har sin egen faste tekst og ber ikke om noen handling.
- **Verdier lekker aldri:** mottaker, avsender, konto og nøkkel holdes i `RedactedValue` (`[redacted]` i JSON, streng, mal-streng og `util.inspect`) og avdekkes kun i selve utsendelsen. Feil er KORTE KODER (`channel_not_configured`,
  `channel_config_invalid`, `channel_config_unavailable`, `channel_transport_missing`, `transport_rejected`, `transport_unreachable`, `transport_outcome_unknown`, `transport_error`, `message_invalid`, `delivery_rate_limited`); leverandørtekst,
  URL (Telegram har nøkkelen i stien) og mottaker forlater aldri adapteren.
- **Feilende kanal er aldri stille:** koden står i leveringssammenfatningen, `health_alert` kommer i intensjonene, et `channel_failure`-varsel opprettes, og varselet blir liggende i utboksen. **Levering minst én gang:** et UKJENT utfall
  (5xx, tidsavbrudd, uleselig 2xx) er `transport_outcome_unknown` og prøves på nytt; en dobbel melding er bedre enn ingen. Kanalen har eget timebudsjett (30 meldinger per time; overskridelsen er det synlige `delivery_rate_limited`).
- **Selvtest («kanalvalg testes før produksjon»):** `ops/nas/security-channel-selftest.sh status` (leser kun miljøet), `... send` (tørrkjøring) og `... send --confirm send-test` (sender ÉT fast testvarsel og skriver én JSON-linje med lukkede felt:
  `ok`, `kind`, `code`, `tested_at`; aldri innhold). Kommandoen kjører i `api`-tjenesten og trenger ingen databasetilgang. Selvtesten dekker miljøkilden; hemmelighetsleverandør-kilden er testet med fakes, ikke mot en ekte leverandør (NOT VERIFIED).
  Resultatet lagres ikke i databasen (eieren tar vare på linjen i sin go-live-logg; en vedvarende historikk er DEFERRED).

## 7. Rate-limit-biblioteket (SD3)

`SecurityRateLimiter` (`modules/core/src/security-events/rate-limit.ts`) er et rent bibliotek med injiserbar monoton klokke, glidende halvåpent vindu og begrenset minne som feiler lukket (`capacity_exceeded`). Seks endepunktklasser med standarder
(grense per vindu, signalterskel): `org_switch` (20 per 60 s, 3), `recovery` (3 per time, 2), `passkey_enrollment` (5 per time, 3), `class_d` (10 per 10 min, 3), `connection_creation` (10 per time, 3), `secret_sensitive` (30 per 60 s, 5).
`denySignal` gjør gjentatt nekt til et signal, og `denySignalToSecurityEvent` gjør signalet til en `rate_limit.repeated_deny`-hendelse (regel `rate_limit_repeated_deny`). **Ikke koblet i `apps/api/src/server.ts` eller noen rute** (hook-pakken), og
telleren er per prosess i minnet (ikke delt mellom api og worker, nullstilles ved omstart): en ærlig begrensning, ikke en skjult.

## 8. Plattform-scope (valget)

Hendelser med `scope = platform` (hemmelighetsanomali, sjekkpunktfeil) lagres i eierens SYSTEMTENANT (kolonnen `scope` skiller dem fra organisasjonens egne). Det finnes bevisst INGEN global tabell runtime kan skrive og INGEN `SECURITY DEFINER`-funksjon.
Et ekte plattformplan med egen rolle er MC9 (DEFERRED). Uten konfigurert systemtenant avvises en plattformhendelse (`platform_scope_unavailable`). RLS-isolasjonen er den samme som for enhver `ORG_OWNED`-tabell.

## 9. Flagg, utrulling og rollback

**Flagg:** `JARVIS_MC_SECEVENTS`. Kun den EKSAKTE verdien `true` slår på. Usatt, tom og `false` er AV. ALT ANNET (`TRUE`, `1`, ` true`) nekter oppstart (api avslutter med kode 1 og `security_events_flag_invalid`; verdien gjengis aldri).
Flagget leses i ÉN fil (`apps/api/src/mc-security-events.ts`, via `securityEventsFlagState`); `main.ts` har én import og én linje etter gateway-oppsettet; worker og `server.ts` er uendret. Compose, `infra/local/service-env.mjs` og `.env.example` videresender
flagget og de fem kanalvariablene (kun api; nøkkelen står aldri i en annen tjeneste).

**AV:** ingen databaselesing, ingen skriving, ingen timer, ingen logglinje, ingen kanal, ingen rute; recorderen er en frosset no-op-fasade som aldri berører databasen (differensialtest i `wpmc13a-startup-wiring`).

**PÅ:** (1) skjemavakt (fail closed): tabellene finnes og runtime-rollen har akkurat SELECT/INSERT på `security_events` og SELECT/INSERT/UPDATE på `security_alerts`; (2) recorder med den uavhengige kanalen; (3) én statuslinje
(`mc_security_events_enabled` med kanalstatus, aldri verdier; en kanal som ikke er klar stopper IKKE oppstarten, men gir `mc_security_events_channel_not_ready`); (4) utboks-sveip hvert minutt (`dispatchPending`; `unref`, overlapper aldri seg selv).
Uten produsenter er virkningen kun leselast (tenantlisten og én spørring per tenant i minuttet).

**Rekkefølge for utrulling AV -> PÅ:**
1. Kjør migrasjon 164 (`migrate`-tjenesten; tillegg uten endring i eksisterende tabeller). Ta sikkerhetskopi som vanlig.
2. Sett kanalvariablene i `.env` (eller hemmelighetsleverandøren): `JARVIS_SECEVENTS_CHANNEL` (`sms` eller `telegram`), mottaker, nøkkel og (SMS) avsender og konto-ID. Start `api` på nytt med flagget fortsatt AV.
3. Kjør `ops/nas/security-channel-selftest.sh status`, deretter `ops/nas/security-channel-selftest.sh send --confirm send-test`. Bekreft at testvarselet kom frem på mottakerens enhet. Ta vare på JSON-linjen.
4. Sett `JARVIS_MC_SECEVENTS=true` og start `api` på nytt. Kontroller loggen: `mc_security_events_enabled` med `channel: "configured"` og ingen `mc_security_events_channel_not_ready`.
5. Les `security_alerts` og `security_events` (tomme til en produsent kobles inn): `SELECT rule_id, severity, state, event_count, notify_attempts, notify_last_error FROM security_alerts WHERE tenant_id = '<tenant>' AND state <> 'resolved' ORDER BY created_at DESC;`

**Rollback:** sett flagget til `false` (eller fjern det) og start `api` på nytt. Tabellene er tilleggstabeller og kan stå urørt (ingen skriving, ingen lesing). Det finnes ingen sletting: hendelser og varsler er
append-only evidens. Merk: med flagget AV håndheves ingenting av dette, og ingen varsler leveres; varsler som lå i utboksen blir liggende til flagget slås på igjen.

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
(feil logges og gir en egen incident) eller fail-closed for en gitt handling.

## 11. Sikkerhet og personvern

- **Ingen modell:** strukturvakten (`wpmc13a-structure-guard`) pinner importene per fil, forbyr modellgateway, LLM, embedding, leverandørkode, filsystem, nettverk og underprosess i kjernen, og låser alle skrivestier (kun én INSERT i `security_events`, fem pinnede UPDATE-setninger i `security_alerts`,
  ingen DELETE/TRUNCATE/DROP, ingen omgåelse). Kanalen i kjernen har ingen databasetilgang og ingen kobling til tilkoblingsregisteret.
- **Ingen hemmeligheter:** hendelser og nøkler skannes; kanalens verdier er `RedactedValue`; feil er koder. Sink-vaktene K7e/K7f er klassifisert (`modules/core/test/fixtures/secret-sink-baseline.json`, to `verified`-rader).
- **Tenant-isolasjon:** begge tabellene er `ORG_OWNED` (MC8a), RLS `ENABLE` og `FORCE` med én tenant-policy og `WITH CHECK`, minimale rettigheter til `jarvis_app`, og triggerfunksjoner med låst `search_path` (WP-SHADOW1).
- **Sletting:** ingen automatisk sletting. Tabellene er ført som `APPEND_ONLY_EVIDENCE` i erasure-baselinen (`modules/erasure/test/d395-erasure-coverage.test.ts`): et gjeldsregister, ikke en løsning. Oppbevaringsfrist, hash-kjede og signerte sjekkpunkter er MC13b.
- **Klient-visninger:** `securityEventClientView` og `securityAlertClientView` gir en klientsikker projeksjon (`alert_ref`-håndtak, ingen interne id-er).

## 12. Tester og verifisering

```
pnpm exec vitest run packages/contracts/test/wpmc13a-security-event.test.ts modules/core/test/wpmc13a-rules.test.ts modules/core/test/wpmc13a-flood.test.ts modules/core/test/wpmc13a-scan-stability.test.ts modules/core/test/wpmc13a-rate-limit.test.ts modules/core/test/wpmc13a-channel.test.ts modules/core/test/wpmc13a-structure-guard.test.ts modules/core/test/wpmc13a-runbook.test.ts
pnpm exec vitest run modules/core/test/wpmc13a-schema.test.ts modules/core/test/wpmc13a-recorder.test.ts modules/core/test/wpmc13a-channel-recorder.test.ts apps/api/test/wpmc13a-security-channel.test.ts apps/api/test/wpmc13a-startup-wiring.test.ts ops/nas/test/wpmc13a-security-channel-selftest.test.mjs
pnpm check:schema-classes
node --experimental-transform-types packages/contracts/scripts/program-index.ts report
```

DB-testene krever embedded Postgres (kjør som en vanlig bruker, ikke root). Ingen test bruker nettverk: kanalen testes med fake transporter og med en stubbet `fetch` som kjører de EKSISTERENDE adapterne.

## 13. Eierhandlinger (NAS) og eksterne forutsetninger

1. Opprett en konto og en kontakt for kanalen (EXTERNAL): en SMS-konto med et eget avsendernummer, eller en egen Telegram-bot og chat. Bruk ikke den samme kontoen som en org-tilkobling bruker.
2. Legg verdiene i `.env` (`JARVIS_SECEVENTS_*`) eller hemmelighetsleverandøren. Kjør selvtesten (§9) og bekreft mottak på en enhet eieren kontrollerer.
3. Beslutt terskler og mottaker (Q-forslag i §16) før flagget slås på i produksjon.
4. Slå på flagget først når oppfølger-pakken kobler produsentene (ellers gir flagget kun tomme tabeller og en kanal som ikke brukes).

## 14. NOT VERIFIED

Ingenting er kjørt mot NAS-en, mot en ekte SMS- eller Telegram-leverandør, mot en ekte hemmelighetsleverandør eller med flagget PÅ i en kjørende container. Meldingsmalens lengde (154 tegn) og tegnsett er regnet og testet, men ikke sett levert som én SMS-del.
Twilio- og Telegram-svarformene er forutsatt fra de eksisterende adapterne (som selv har egne UVERIFISERT-merknader). Embedded Postgres 16 i testene er ikke NAS-ens Postgres. Ytelse under reell last er ikke målt.

## 15. DEFERRED og PARTIAL (ærlig liste)

- Produsent-hooks og kobling av rate-limit-biblioteket i rutene (§10), UI og eier-CLI for å anerkjenne/løse varsler (`recorder.acknowledgeAlert` og `resolveAlert` finnes som API).
- MC13b: hash-kjede, signerte sjekkpunkter, retensjon, eksport (SIEM); ekte plattformplan (MC9); sletting av hendelser (erasure-gjeld).
- Kun ÉN kontakt for hele installasjonen (ikke per organisasjon); e-post som kanal; vedvarende selvtest-historikk; selvtest av hemmelighetsleverandør-kilden mot en ekte leverandør.
- Ingen re-varsling når et åpent varsel eskalerer (alvor eller intensjoner opp) i samme vindu; neste vindu gir nytt varsel. Et varsel som har brukt opp 8 leveringsforsøk blir liggende uten automatisk ny armering (synlig som `notify_attempts = 8`
  og `notify_last_error`; et `channel_failure`-varsel er opprettet).
- Rate-limit-telleren er per prosess i minnet. Et varsel er per tenant; en oversikt på tvers av organisasjoner finnes ikke.

## 16. Forslag til beslutninger, åpne spørsmål og ledger/matrise (ikke ført i de delte dokumentene)

**Beslutningsforslag (D):**
- **D-A (grense):** Security Event Plane (lager, regelmotor, tilstandsmaskin, rate-limit-policy) er `JARVIS_CANONICAL`; kanalleverandør og mottakerens konto er `EXTERNAL` bak en port. `CORE_DEPENDENCY_DECISION_REQUIRED=false`. Begrunnelse: D-64.
- **D-B (plattform-scope):** plattformhendelser lagres i eierens systemtenant med `scope = platform` til MC9; ingen global tabell, ingen `SECURITY DEFINER`.
- **D-C (kanal):** den uavhengige kanalen leser mottaker og nøkkel fra miljø og deretter hemmelighetsleverandør, aldri fra tilkoblingsregisteret; én fast korthetsmal; levering minst én gang (en dobbel melding foretrekkes over ingen); `transport_outcome_unknown`
  er en synlig feil; eget timebudsjett.
- **D-D (fail-closed):** ukjent eller ugyldig hendelse gir et `unknown_event`-varsel; et ugyldig flagg nekter oppstart; terskler kan ikke settes utenfor intervaller som gjør en regel død.

**Åpne spørsmål (Q):**
- **Q-terskler:** er standardene riktige (3 per 10 min klasse D, 3 per time innrulling, 6 per 10 min org-bytte, 5 per 10 min innlogging), og skal intervallene i §4 endres?
- **Q-mottaker:** hvem er «eierens recovery-kontakt» når flere organisasjoner kommer, én kontakt for installasjonen eller én per organisasjon?
- **Q-kanalvalg:** SMS (Twilio) eller Telegram som primær; skal e-post bygges (krever en ny adapter og en leverandørbeslutning etter D-64)?
- **Q-eskalering:** skal et eskalert varsel re-varsles, og skal et varsel med utbrukte forsøk kunne armeres på nytt (krever en kontraktendring)?
- **Q-oppbevaring:** frist og sletting av hendelser (APPEND_ONLY_EVIDENCE-gjelden) i MC13b.

**Ledger og matrise:** SD1 og SD2: CODE_FIXED (bibliotek, lager og motor; NOT VERIFIED; produsentene DEFERRED til hook-pakken). SD3: PARTIAL (biblioteket ferdig, ikke koblet). SD4: PARTIAL (typede intensjoner; scopede kill/revoke ikke bygget).
DV7: PARTIAL (port, adaptere og selvtest bygget; EXTERNAL konto og kontakt; NOT VERIFIED mot ekte kanal). Programindeksen har skjerven `core.security-events` (kontrakt, tabeller, migrasjon 164, `pending_work` for hook-pakken og MC13b).
