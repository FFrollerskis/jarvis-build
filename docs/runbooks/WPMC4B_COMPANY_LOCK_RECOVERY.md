# WP-MC4b: Company Lock, distinct-device, recovery og succession

Status: **DORMANT**. Alt under er bygget, testet mot ekte Postgres og slått AV som standard. Ingenting endrer atferd før eieren selv setter `JARVIS_MC_COMPANY_LOCK` (observe, så enforce) og/eller `JARVIS_MC_RECOVERY=on` i `.env`, og kjører `ops/nas/company-lock.sh` / `ops/nas/recovery.sh`. Uten flaggene er api og worker identiske med forrige versjon (differensialtester). Migrasjon 167 og 168 er expand-only og kan stå urørt hvis flaggene settes tilbake til `off`.

Dette er en eier-/driftsrunbook (norsk). Beslutninger som trenger eieren står i «Forslag til beslutninger» sist i dokumentet; ingenting er skrevet i de delte dokumentene (beslutningslogg, åpne spørsmål, ledger, statusfiler).

## 1. Hva dette er (og D-64-porten)

HF3 MC-4 del b består av fire ting som deler samme databasemodell og samme flagg-disiplin:

| Del | Hva | Eier av sannheten |
|---|---|---|
| Company Lock (K3) | tier-baserte låser på org-sesjoner: åpning, org-bytte, gjenopptakelse (inaktivitet, maks alder, ferskt step-up, risiko) | `JARVIS_CANONICAL` (regler, tabell, policyer) |
| Distinct-device (K2) | den ekte kilden til en andre signerende enhet for klasse D (godkjenning v2), pluss en servereid vakt «initierende enhet er ikke den andre enheten» | `JARVIS_CANONICAL` |
| Prompt-vern (K4) | anti-MFA-tretthet: tak per godkjenner, nedkjøling for et avvist prompt, ledger uten parametre | `JARVIS_CANONICAL` |
| Recovery og succession (K5-K7) | tilstandsmaskin med nedkjøling, uavhengig varsling, signert godkjenning, tidsbegrensede nødtilganger | `JARVIS_CANONICAL`; IdP-passnøkkel-tilbakestilling er `EXTERNAL` bak `IdentityRecoveryPort` |

**D-64 (Core-vs-Adapter): `CORE_DEPENDENCY_DECISION_REQUIRED=false`.** Ingen ny leverandør, ingen SDK, ingen ny avhengighet. Varsling bruker de EKSISTERENDE MC-13a-transportene (SMS via Twilio, Telegram) og samme plattformkanal-konfigurasjon (`JARVIS_SECEVENTS_*`). IdP-delen (nullstille en passnøkkel hos identitetsleverandøren) er en port med en ærlig «ikke koblet»-adapter (`BLOCKED_EXTERNAL`).

**Bygges IKKE her:** UI/onboarding (MC11), IdP-adapter, APNs/push, plattformattestering, MC-13a-produsentkroker, finance org-binding (MC10), endringer i MC-7s policyformat eller gate-logikk, MC-4a-tilstandsmaskinen eller eksisterende signeringsbyter (v1, v2 og andre-enhet-bytene er byte-like som før).

## 2. Flagg, oppstart og paritet

| Variabel | Verdier | Lest av |
|---|---|---|
| `JARVIS_MC_COMPANY_LOCK` | `off` (standard; usatt og tom = off), `observe`, `enforce` | api og worker (ÉN gang per prosess) |
| `JARVIS_MC_RECOVERY` | `off` (standard), `on` | api (rute, sveip) og worker (kun konfigurasjonskontroll) |
| `JARVIS_MC_RECOVERY_COOLING_OFF_S` | valgfritt heltall 3600 til 2592000 (standard 86400) | api |
| `JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S` | valgfritt heltall 3600 til 604800 (standard 86400): fristen kontaktinnehaveren har til å BEKREFTE en uautentisert start | api (og kontrollen i worker) |
| `JARVIS_RECOVERY_SOURCE_KEY` | valgfri HEMMELIGHET, minst 32 synlige tegn (kun api; aldri i worker, logg eller revisjon): HMAC-nøkkelen kilde- og subjektreferansene i forsøkslageret avledes med. Usatt = en tilfeldig nøkkel per prosess (tellerne nullstilles da ved omstart) | api |

Regler (api OG worker nekter å starte, exit 1, melding med KUN kodene, aldri verdien):

- ukjent verdi (`Enforce`, `ON`, `true`, ` observe`): `company_lock_mode_invalid` / `recovery_mode_invalid`. En skrivefeil blir aldri en stille `off` eller en stille `enforce`.
- `JARVIS_MC_COMPANY_LOCK=observe|enforce` uten `JARVIS_MC_ORG_SESSIONS=true`: `company_lock_requires_org_sessions` (som i sin tur krever medlemskap v2).
- `JARVIS_MC_RECOVERY=on` uten `JARVIS_MC_MEMBERSHIP_V2=true`, uten `JARVIS_MC_DEVICE_TRUST=observe|enforce` eller med ugyldig nedkjøling, bekreftelsesfrist eller serverhemmelighet: `recovery_requires_membership_v2`, `recovery_requires_device_trust`, `recovery_cooling_off_invalid`, `recovery_confirm_window_invalid`, `recovery_source_key_invalid`.
- PÅ krever migrasjon 168 (lock) og 167 (recovery); en manglende migrasjon stopper oppstarten (aldri tolket som «alt i orden»).
- Worker har paritet: lock-konfigurasjonen kontrolleres, og prompt-ledgeren brukes av `ConfirmationStore` også der (agent-stien kjører i workeren: ellers ville en jobb omgått vernet). Workeren utsteder aldri grants og har ingen recovery-rute.
- Oppstartsmeldingene (strukturerte logglinjer; kun faste koder og tall): `mc_company_lock_enabled`, `mc_company_lock_config_invalid_refusing_to_start`, `mc_company_lock_startup_failed_refusing_to_start`, `mc_recovery_enabled`, `mc_recovery_config_invalid_refusing_to_start`, `mc_recovery_startup_failed_refusing_to_start`; sveipet logger `mc_recovery_sweep` og `mc_recovery_sweep_failed`, og en nektet andre enhet `mc_second_device_denied`.

## 3. Company Lock

### 3.1 Tier

`organizations.security_tier` har et LUKKET vokabular: `standard`, `elevated`, `high` (NULL = standard). En ukjent verdi behandles som `high` (aldri slakkere enn i dag). Migrasjon 168 legger CHECK-en til `NOT VALID` og validerer den bare hvis ingen eksisterende rad bryter den (en `NOT VALID`-CHECK gjelder alle nye radversjoner, så en avvikende rad må rettes med `set-tier` før andre kolonner på den endres); finn evt. avvikere med:

```sql
SELECT tenant_id, security_tier FROM organizations WHERE security_tier IS NOT NULL AND security_tier NOT IN ('standard', 'elevated', 'high');
```

**ADVARSEL (fiks-runde 1, A-L3):** kjør denne spørringen FØR migreringen (eller `ops/nas/company-lock.sh list-invalid-tiers` etterpå, som lister de samme radene uten å endre noe). Hver rad den finner gjør at vokabular-CHECK-en blir stående `NOT VALID`, og da avvises HVER oppdatering av organisasjonsraden (livssyklus, navn, eier, også en uten endring) av databasen til verdien er rettet med `set-tier --tier standard|elevated|high|none`. Ingenting rettes automatisk; i drift behandles en ukjent verdi som `high` (aldri slakkere).

**`standard` = dagens regler** (eierens egne tenanter: D-41, ingen ny friksjon; kun én tier-lesing, ingen skriving). Sett tier med `ops/nas/company-lock.sh set-tier --tenant T --tier elevated --confirm T` (dry-run uten `--confirm`). Revisjon: `company_lock.tier_set`.

### 3.2 Standardterskler (kode-standarden; en policy kan KUN stramme)

| Terskel | standard | elevated | high |
|---|---|---|---|
| maks sesjonsalder (fra det opprinnelige enhetsbeviset) | ingen | 900 s | 600 s |
| inaktivitet før lås | ingen | 300 s | 120 s |
| step-up maks alder (org-bytte og gjenopptakelse) | ingen | 600 s | 300 s |
| ferskt step-up ved åpning/bytte | nei | ja | ja |
| klasse D-avslag siste 10 min som eskalerer | ingen | 3 (step-up) | 2 (lås) |
| `device.trust_would_deny` siste 60 min | ingen | 5 (ved bytte) | 3 (alltid) |
| «ny enhet» yngre enn | ingen | 24 t (åpning/bytte) | 24 t (alltid) |
| prompt-tak per godkjenner / vindu / nedkjøling (K4) | 5 / 600 s / 900 s | 5 / 600 s / 900 s | 3 / 600 s / 1800 s |

Verdiene er et FORSLAG (Q-forslag under). `ops/nas/company-lock.sh status --tenant T` skriver tieren (rå og effektiv) og den gjeldende policyen med kontrollsum per versjon; `ops/nas/company-lock.sh template` skriver kode-standarden som JSON.

### 3.3 Vurderingsrekkefølge (første treff vinner; ren funksjon `evaluateCompanyLock`)

1. ugyldig input: `deny` (`invalid_input`). 2. `standard`: `allow`. 3. enhetens tillit (MC-4a): `revoked`/ukjent: `deny`; `limited`: `deny` ved åpning/bytte, `lock` ved gjenopptakelse/pågående. 4. åpen recovery for personen: som `limited` (en UBEKREFTET uautentisert start er ikke «åpen» i denne forstand: den har ikke rørt noe). 5. sesjonsalder `>=` maks: `lock`. 6. inaktivitet `>=` grensen: `lock`. 7. step-up: åpning/bytte krever en signert eier-økt når tieren sier det; styrke under `signed` krever step-up; ved bytte/gjenopptakelse må siste step-up finnes og være yngre enn grensen. 8. risiko («risikosignal krever step-up», fiks-runde 1): et FERSKT signert step-up (yngre enn step-up-grensen; nøyaktig på grensen er IKKE fersk; ingen grense betyr at et step-up aldri blir gammelt) fjerner ALLE risikoårsakene for åpning, bytte, gjenopptakelse og pågående forespørsler i alle tier: en ny enhet er ikke lenger utestengt i 24 timer, men åpner med et ferskt bevis. Uten et ferskt step-up (en pågående forespørsel med et gammelt step-up, eller en åpning uten bevis) gjelder: risikokilden sviktet i `high` = `step_up_required` (`risk_source_unavailable`; fail closed), klasse D-avslag (`elevated`: step-up, `high`: lås), ny enhet, gjentatte trust-avslag. Konsekvens (bevisst, lead-beslutning): lås ved en serie klasse D-avslag og trust-avslag slår først inn når sesjonens step-up er blitt gammelt (`elevated` 600 s, `high` 300 s). 9. `allow`. Grenser er nådd ved LIK ELLER OVER (`>=`).

Hendelsene er `open` (ny org-sesjon), `switch` (org-bytte), `resume` (en sesjon som har vært ubrukt i minst 60 s) og `request` (pågående rekke); beslutningene er `allow`, `step_up_required`, `lock` og `deny`. Årsakskodene (det eieren ser i revisjonen, aldri klienten):

| Årsak | Betyr |
|---|---|
| `standard_tier` | tieren er `standard`: ingen lås |
| `allowed` | alle kontroller bestått |
| `invalid_input` | ugyldig input til vurderingen (alltid `deny`) |
| `device_revoked` | enhetens tillit er tilbakekalt eller ukjent |
| `device_limited` | enheten er `limited` (MC-4a) |
| `recovery_open` | personen har en åpen recovery (autentisert, operatør, succession eller en BEKREFTET uautentisert start) |
| `max_session_exceeded` | sesjonsalderen har nådd maksgrensen |
| `idle_exceeded` | inaktiviteten har nådd grensen |
| `switch_step_up` | åpning/bytte krever en signert eier-økt (step-up) |
| `auth_strength_insufficient` | autentiseringsstyrken er under `signed` |
| `step_up_missing` | ingen step-up på rekord ved bytte/gjenopptakelse |
| `step_up_stale` | siste step-up er eldre enn grensen |
| `risk_class_d_denials` | for mange nylige klasse D-avslag (kun uten et ferskt step-up) |
| `risk_new_device` | enheten er yngre enn «ny enhet»-vinduet (kun uten et ferskt step-up) |
| `risk_trust_denials` | gjentatte `device.trust_would_deny` for enheten (kun uten et ferskt step-up) |
| `risk_source_unavailable` | risikokilden kunne ikke leses i `high` (feil eller tidsgrense); et ferskt step-up fjerner kravet |

Klienten får kun tre handlingsbare svar (`step_up_required`, `reauthorization_required`, `action_not_permitted`), aldri hvorfor. En låst sesjon låses opp av et nytt enhetsbevis (step-up som i dag), aldri av å vente; en tilstandsårsak (begrenset enhet, åpen recovery) faller først bort når tilstanden er endret. Risikoårsakene krever et ferskt step-up og fjernes av det.

### 3.4 observe og enforce

- `observe`: ingen atferdsendring. Revisjon `company_lock.would_deny` (payload: modus, flate `issue|verify|switch`, hendelse, tier, beslutning, årsak: kun faste koder) for hver vurdering som ville blitt nektet. En feil i lock-koden kan ikke endre en avgjørelse.
- `enforce`: nekter. Revisjon `company_lock.denied`. `verify` gir `reauthorization_required`, org-bytte `step_up_required` eller `switch_denied` (lås/nekt: `company_locked` internt), utstedelse av en NY org-sesjon nektes før noe skrives.
- «Sist brukt» (`session_grants.last_seen_at`) skrives høyst én gang per 15 s per grant og kun med flagget PÅ; en låst sesjon rører den aldri.
- Risikokilden leses på kallerens transaksjon med tidsgrense (250 ms), og databasespørringen AVBRYTES på fristen (`statement_timeout` i et savepoint som rulles tilbake: transaksjonen er frisk etterpå og fristen lekker ikke videre). To delvise indekser på `audit_events` (`audit_events_class_d_deny_idx`, `audit_events_trust_would_deny_idx`) gjør tellingene proporsjonale med antall MATCHENDE rader (målt: risikotellingen 0,1 ms og verify i `high` 4,6 ms ved 156 000 rader, mot 42 ms uten indeksene). En kilde som svikter er aldri et unntak ut av `verify` og sender alltid signalet `risk_source_unavailable`; i `elevated` gir den null risiko (fail-open), i `high` kreves et ferskt step-up (fail closed: `step_up_required`, årsak `risk_source_unavailable`).

### 3.5 Policy

Versjonert og uforanderlig (`org_lock_policies`; runtime har kun SELECT). Publiser fra eierens maskin:

```
ops/nas/company-lock.sh template > policy.json          # kode-standarden som utgangspunkt (rediger KUN mot strengere verdier)
ops/nas/company-lock.sh publish --tenant T --stdin --reason "kortere inaktivitet" --confirm T < policy.json
```

En policy som er løsere enn standarden avvises (`policy_looser_than_default`), som en med ukjente nøkler eller feil format (`policy_invalid`). Kontrollsummen sjekkes ved HVER lesing; en uleselig versjon hoppes over: den siste LESBARE versjonen (blant de 20 nyeste) gjelder, så en korrupt siste versjon aldri gir en løsere verdi enn eieren allerede har publisert; er ingen av dem lesbare gjelder kode-standarden. Signalet `policy_unreadable` sendes i begge tilfeller, og `status` viser hvilken versjon som gjelder. Begrunnelsen skannes for hemmeligheter før lagring. Revisjon `company_lock.policy_published` (versjon, forrige, kontrollsum: aldri innholdet).

## 4. Distinct-device (andre signerende enhet)

Når en policy (MC-7) krever en andre enhet for klasse D, bruker godkjenneren en annen enhet enn den som initierte handlingen. Den ekte kilden (`PgSecondDeviceEvidenceVerifier`) kobles KUN med `JARVIS_MC_COMPANY_LOCK=enforce` og authority v2 PÅ; ellers gir en slik policy fortsatt `second_device_unavailable` (nekt).

Beviset godtas bare når ALLE holder (én lesing, ett øyeblikksbilde; hver betingelse har en egen intern kode, porten svarer utad kun `second_device_invalid`): (a) enheten er registrert i forespørselens tenant og eid av godkjenneren; (b) forskjellig fra hovedenheten på NØKKELnivå; (c) ikke tilbakekalt, `trusted` og nødvendig posture fersk; (d) enhetstypen er tillatt; (e) gyldig Ed25519-signatur over signeringsbytene (eget domene, bærer nonce og `request_digest`); (f) `signed_at` innenfor 30 s klokkeavvik og ikke etter utløpet; (g) bundet til nyttelasten. I tillegg sjekker en servereid vakt at den INITIERENDE enheten (fra grantet, aldri en klientpåstand) ikke er den andre enheten (`initiator_not_distinct`).

De interne kodene (revisjon og logg; aldri utad): `input_invalid`, `binding_mismatch` (bytene bærer en annen tenant, hovedenhet eller godkjenner enn forespørselen), `same_device_as_primary`, `not_registered`, `tenant_mismatch`, `not_owned_by_approver`, `primary_unavailable` (hovedenheten mangler nøkkel: kan ikke sammenlignes, nekt), `no_key`, `same_key_as_primary`, `revoked`, `not_trusted`, `kind_not_allowed`, `bad_signature`, `signed_at_invalid`, `signed_in_future`, `signed_before_issue`, `signed_after_expiry`, `approval_expired`, `initiator_not_distinct`, `lookup_failed` (en lesing feilet: nekt).

**Hva godkjenneren gjør:** åpner godkjenningen på den andre enheten (telefon/klokke), leser sammendraget (organisasjon, handling, mål, beløp og valuta; aldri rå parametre) og signerer. Klientvisningen er MC11 (`DEFERRED`).

**Enhetstyper:** `iphone` og `watch` er primære. `mac`, `windows` og `web_browser` er **INTERIM** (tillatt til en telefon er rullet ut; nøkkelen ligger i en brukerprofil/nettleser og er svakere enn en maskinvarebundet nøkkel). `voice_gateway`, `telegram_gateway`, `api_client`, `service` og `legacy_unknown` kan ALDRI være andre enhet (tjenester, porter og skript er ingen menneskelig bekreftelse).

## 5. Prompt-vern (anti-MFA-tretthet)

En vakt FØR en klasse D-bekreftelse opprettes (påvirker aldri en eksisterende og endrer ikke MC-7s avgjørelseslogikk):

- **agent-stien** (modell, agent, system, kanal) kan nektes: `approval_prompt_rate_limited` (for mange prompts til samme godkjenner i vinduet) eller `approval_prompt_suppressed` (et AVVIST eller ubesvart utløpt prompt for samme godkjenner, verktøy og handling er ikke kjølt ned; nedkjølingen er BEVISST uavhengig av parameterne: en agent som endrer en irrelevant nøkkel for å få en ny hash omgår den ikke, fiks-runde 1). Brukeren får en ærlig melding om at ingen ny forespørsel er sendt.
- **menneske-stien** (eierens egen autentiserte forespørsel) nektes ALDRI og kan sende et avvist prompt på nytt (D-41: et menneske kan alltid spørre seg selv).
- **Hva godkjenneren ser** (K4 c): kun organisasjon, handling (`verktøy.handling`), mål, beløp (minste enhet) og valuta, utledet av SAMME deterministiske binding som godkjenningen signeres mot (aldri fra en påstand og aldri råparametre). En handling uten bindingsregel har `null` for mål, beløp og valuta.
- Ledgeren (`approval_prompt_events`, append-only, DB-eid tidspunkt) har kun id-er, faste koder og SHA-256 av parametrene; aldri parametre, beløp eller mottakere. Hendelsene er `issued`, `approved`, `rejected`, `expired`, `superseded`, `rate_limited` og `suppressed`; stien er `agent` eller `human`. Vinduer og nedkjøling regnes på databasens klokke.
- `observe` skriver bevisene (`approval_prompt.rate_limited|suppressed`, ALLOW) men slipper prompten gjennom; `enforce` nekter. En feil i ledgeren kan i `observe` aldri endre noe (savepoint); i `enforce` feiler alt lukket.

## 6. Recovery

### 6.1 Tilstandsmaskinen (samme i kode og i databasetriggeren; testet for alle 90 tilstandspar)

Tilstandene er `requested`, `notifying`, `cooling_off`, `awaiting_approval`, `approved`, `completed`, `denied`, `cancelled`, `expired` og `blocked_notification`.

`requested -> notifying -> cooling_off -> awaiting_approval -> approved -> completed`. Hver åpen tilstand kan også gå til `denied`, `cancelled` og `expired`; `notifying` kan gå til `blocked_notification`. 21 lovlige kanter; terminale rader (`completed`, `denied`, `cancelled`, `expired`, `blocked_notification`) er uforanderlige. Typer: `lost_device`, `new_passkey`, `account_recovery` (og `succession`, se 7). Én åpen recovery per (tenant, person) (unik indeks).

Databasen håndhever: nedkjølingens sluttid fra DATABASENS klokke (appen kan aldri velge den), gulv (1 time; succession 24 timer) og tak (30 døgn), en levetid på høyst 60 døgn, at varslene er LEVERT før nedkjølingen starter (plattformraden alltid; for en uautentisert start også subjektets rad, som bærer kodene; for en succession minst én eier-varsling, og subjektets egen rad er forsøkt men ikke blokkerende), at `awaiting_approval` ikke nås før nedkjølingen er utløpt og, for en UAUTENTISERT start, ikke før kontaktinnehaveren har bekreftet (`contact_confirmed_at`), at `approved` har nok godkjenninger (ingen avslag), at `completed` har en fullføringshandling og resultatet `ok` (handlingen følger typen NØYAKTIG: tapt enhet = innrullingsbillett, ny passnøkkel = tilbakestilt passnøkkel, kontogjenoppretting = begge, succession = capabilities), at `expired` ikke settes før levetiden er nådd (unntak: en uautentisert start som aldri ble bekreftet utløper ved `confirm_deadline`), og at hashene av engangs-kodene (avbryt og bekreft) bare kan settes ved `requested -> notifying` (og `cancel_token_used_at` bare ved et avbrudd). `contact_confirmed_at` settes ÉN gang av databasens klokke, kun for en uautentisert rad med bekreftelseskode, i `notifying`/`cooling_off` og før fristen.

Verifiseringsstegene (`verification_steps`, kun voksende): `subject_contact_notified`, `org_owner_notified`, `platform_notified`, `contact_confirmed`, `cooling_off_elapsed`, `approval_recorded`, `custodian_quorum`, `identity_proof_recorded`, `completion_executed`. Årsakskodene (`last_reason_code`): `requested`, `notifications_queued`, `notifications_delivered`, `notification_failed`, `no_recipient`, `contact_confirmed`, `cooling_off_elapsed`, `approved`, `completed`, `cancelled_by_subject`, `cancelled_by_token`, `cancelled_by_owner`, `superseded_by_authenticated`, `denied_by_owner`, `denied_by_policy`, `expired`, `unconfirmed_expired`, `membership_changed`, `stale_request` (`cancelled_by_subject` er beholdt i det lukkede vokabularet for gamle rader; det autentiserte avbruddet er fjernet). Startkanalen er `authenticated_session`, `unauthenticated_web` eller `operator_cli`. Fullføringshandlingene er `issue_enrollment_ticket`, `reset_passkey`, `issue_ticket_and_reset_passkey` og `grant_succession_capabilities` (kun succession); resultatene `ok`, `ticket_failed`, `idp_unavailable`, `idp_failed`, `membership_changed`.

**Teller-lageret `recovery_attempts`** (fiks-runde 1): ett rydbart tikk per FORSØK på å starte en recovery, ALLE utfall (`started`, `already_open`, `rate_limited`, `no_contact`, `membership_unusable`, `signal_failed`) for de to klassene `unauthenticated_web` og `authenticated_session`. Ingen rå IP, sesjon eller person-id: `source_ref` og `subject_ref` er HMAC-SHA256 (nøkkel `JARVIS_RECOVERY_SOURCE_KEY`, domene og tenant bundet). Lageret er AVGRENSET: kun KJENTE tenanter får rader, høyst `record_cap` (120) rader per tenant og klasse i timen (når taket er nådd er grensen uansett nådd), og sveipet sletter rader eldre enn 25 timer. Ingen UPDATE (runtime kan telle og rydde, aldri endre). Operatør- og succession-starter lagres ikke (de er unntatt grensene). Revisjonsraden for et avvist forsøk skrives kun når tikket ble lagret (en flom kan ikke få `audit_events` til å vokse uten tak).

### 6.2 Forløpet

1. **Start** (to veier med FORSKJELLIG tillit; fiks-runde 1, A-HIGH-1/B-H1):
   - **Uautentisert** (`POST /recovery/request {tenant_id, person_id, kind}`; subjektet er kun klartekst en angriper kan kjenne): krever en AKTIV, testet kontakt. Starten oppretter raden og varsler subjektets uavhengige kontakt, men **nedgraderer og utløper ALDRI noe** (ingen enhet, ingen ventende klasse D-bekreftelse, ingen `recovery_open`-risiko for Company Lock). Raden har en bekreftelsesfrist (`confirm_deadline`, standard 24 t); en start som ikke bekreftes utløper (`unconfirmed_expired`) uten å ha rørt noe og kan aldri gå til godkjenning.
   - **Autentisert** (`Authorization: Bearer <grant>` og kun `{kind}`; identiteten kommer fra grantet) og operatøren (`ops/nas/recovery.sh request`) og succession: `recovery_started`-signalet nedgraderer subjektets enheter (`limited`, MC-4a) og ventende klasse D-bekreftelser utløper, på SAMME transaksjon som raden opprettes; svikter signalet, opprettes ingenting (`signal_failed`). En slik start AVLØSER en ubekreftet uautentisert forespørsel for samme person (`superseded_by_authenticated`: revidert, signalert og varslet), så en angriper aldri kan holde «én åpen» og sperre en nødstart.
   - «Åpen recovery» leses FØR noe signal sendes: en forespørsel som avvises som `already_open` (eller av en rategrense) rører ingenting (ingen nedgradering, ingen historikkrad).
2. **Varsling** (`advance`): plattformkanalen er PÅKREVD (uten den: `blocked_notification`), subjektets kontakt og de andre org-eierne varsles. Meldingen er en FAST kort mal (ren ASCII, én linje: type, tid, 12-tegns referanse; aldri tenant, person, enhet eller kontakt til plattform/eiere). Subjektet får i tillegg organisasjonen, recovery-id-en og engangskoder: `avbryt-kode: rct_...` og, for en UAUTENTISERT start, `bekreft-kode: rcf_...` (to forskjellige koder; kun SHA-256 lagres). En uautentisert start krever at subjektets melding er levert. Én feilet levering = `blocked_notification` (aldri stille); unntak: en succession venter ikke på subjektets egen melding (et dødt nummer skal ikke gjøre en nødarv umulig), men krever minst én levert eier-varsling i tillegg til plattformen.
3. **Bekreftelse** (kun en uautentisert start): kontaktinnehaveren svarer «ja, det var meg» med `POST /recovery/confirm {tenant_id, recovery_id, token}`. FØRST NÅ skjer `recovery_started` (enhetene blir `limited`, ventende bekreftelser utløper) i SAMME transaksjon som `contact_confirmed_at` settes av databasen; svikter nedgraderingen, står raden ubekreftet og koden virker fortsatt. Koden er engangs; replay, feil kode, en annen recovery eller tenant, en avbryt-kode brukt som bekreftelse og en autentisert start gir alle det samme stille svaret.
4. **Nedkjøling** (standard 24 t; konfigurerbar 1 t til 30 døgn). Avbrudd: `POST /recovery/cancel` med koden (`{tenant_id, recovery_id, token}`), operatøren (`ops/nas/recovery.sh cancel`) eller eieren. **Det finnes INGEN autentisert avbruddsvei** (en `limited` enhets passive grant ville kunne avbryte offerets legitime recovery): kode-rutene bruker aldri `Authorization`. Kun SHA-256 av koden lagres; den er engangs. Etter en BEKREFTET og avbrutt recovery står enhetene `limited` til eieren gjenoppretter dem: `ops/nas/device-trust.sh status --tenant T --person P` lister enhetene (årsak `recovery_started`), og `ops/nas/device-trust.sh set-state --tenant T --device D --to trusted --confirm T` gjenoppretter én enhet om gangen (årsak `owner_restored`); automatisk gjenoppretting er `DEFERRED`. Etter et avbrudd FØR bekreftelse er det ingenting å gjenopprette.
5. **Godkjenning** (etter nedkjølingen og, for en uautentisert start, bekreftelsen; levetid nedkjøling + 7 døgn): en org-eier signerer en `RecoveryApproval` (domene `jarvis.recovery-approval.v1`) fra en betrodd enhet av tillatt type (`ops/nas/recovery.sh approve-signed ... --stdin`), eller plattformeierens operatør (`approve`). Aldri subjektet selv. Alt verifiseres i én transaksjon med radlås (rolle, enhet, tillit, signatur, tid). Den signerte nyttelasten er bundet til (tenant, recovery-id, subjekt, type, godkjenner, godkjennerrolle `org_owner` eller `custodian`, enhet, beslutning `approve` eller `deny`, nonce) og har høyst 15 minutters levetid med 30 s klokkeavvik: en godkjenning kan ikke flyttes til en annen recovery, og én godkjenning per person og per nøkkel er unik. De interne avslagskodene (aldri utad): `input_invalid`, `payload_invalid`, `request_mismatch`, `recovery_not_awaiting`, `approver_is_subject`, `approver_role_invalid`, `device_not_registered`, `device_tenant_mismatch`, `device_not_owned_by_approver`, `device_revoked`, `device_not_trusted`, `device_kind_not_allowed`, `bad_signature`, `issued_at_invalid`, `issued_in_future`, `approval_expired`, `ttl_too_long`.
6. **Fullføring** (`ops/nas/recovery.sh complete`): ALT skjer i ÉN transaksjon med radlås fra første lesing til siste skriving (to samtidige fullføringer serialiseres: den andre ser `completed` og får `not_approved`; en fullføring som venter lenger enn 10 s på låsen gir `busy`). Medlemskapet må fortsatt være brukbart (ellers `cancelled`/`membership_changed`), og minst én godkjenning må fortsatt TELLE: godkjenneren REVURDERES NÅ (rolle, enhet, nøkkel, tilbakekalling og tillit): mistet eierrollen = `approver_role_lost`, enheten er borte eller har fått en annen nøkkel = `approver_device_missing`, tilbakekalt = `approver_device_revoked`, nedgradert (`limited`) = `approver_device_not_trusted`, enhetstypen er ikke lenger en ekte brukerenhet = `approver_device_kind_not_allowed`; operatørens egen godkjenning har ingen rolle eller enhet og teller alltid. En nektet fullføring revideres (`recovery.blocked`), gir signalet `recovery_conflict` og lar recoveryen stå `approved` til den avbrytes eller utløper (gjenopprettes rollen eller tilliten, kan den samme godkjenningen fullføres). `--device-kind` kan KUN være en ekte brukerenhet (`iphone`, `watch`, `mac`, `windows`, `web_browser`); `service`, `api_client`, `voice_gateway` og `telegram_gateway` avvises (`device_kind_not_allowed`). En innrullingsbillett utstedes via den EKSISTERENDE `createEnrollmentTicket` i SAMME transaksjon som fullføringen (`lost_device`, `account_recovery`; en feil etter billetten ruller den tilbake, så det finnes aldri en billett uten fullføring; hemmeligheten skrives ÉN gang til terminalen, lagres og logges aldri) og/eller IdP-porten ber om passnøkkel-tilbakestilling (`new_passkey`, `account_recovery`: i dag `idp_unavailable`, se 12). En feil lar recoveryen stå `approved` (prøv igjen eller avbryt).
7. **Sveip** (hvert minutt i api): varsler en `requested`-rad som står (60 s), blokkerer en `notifying`-rad som henger (15 min: mange mottakere x to forsøk x 10 s kan overstige de gamle fem minuttene), flytter utløpt nedkjøling til `awaiting_approval` (en uautentisert start kun etter bekreftelse), utløper åpne rader (og ubekreftede uautentiserte starter ved bekreftelsesfristen), og rydder teller-lageret. Tenantene kommer fra katalogen `jarvis_list_all_tenant_ids` (høyst 1000: er taket nådd, logger sveipet `catalog_capped`; paginering er `DEFERRED` fordi funksjonen ikke har en markør og en ny definer-funksjon ikke er lov i denne migrasjonen).

Rategrenser (KLASSEVIS; ALLE utfall teller, også `already_open`, rategrense, ukjent subjekt og ingen kontakt; fiks-runde 1):

| Klasse | Subjekt | Kilde | Tenant | Plattform | Pause |
|---|---|---|---|---|---|
| uautentisert (`unauthenticated_web`) | 3 per døgn (kun uautentiserte forsøk) | 5 per time | 60 per time | 120 starter per time (i prosessen) | 600 s |
| autentisert sesjon | ingen (kvoten kan ikke brennes av en uautentisert part) | 5 per time per sesjon | ingen | ingen | 600 s |
| operatør (`operator_cli`) og succession | UNNTATT | UNNTATT | UNNTATT | UNNTATT | UNNTATT (revisjon beholdes) |

Kilden er en HMAC (serverhemmelighet) av IP/sesjon + tenant, aldri en rå IP; pausen regnes fra forrige FORSØK for samme subjekt og klasse (også et nektet forsøk er et tikk). Grensene er nådd ved LIK ELLER OVER. En angriper kan dermed aldri sperre en nødstart (operatør/succession) eller en legitim autentisert start. De uautentiserte rutene har i tillegg en streng per-IP-grense (som `AUTH_ROUTES`): alle fire rutene når de finnes. **Ingen konto-orakel**: hvert velformet svar er `202 {"accepted": true}` med minst 800 ms varighet uansett utfall (ukjent konto, ingen kontakt, rategrense, åpen recovery, feil kode, intern feil); utfallet vises kun for kontoens eier via varselet og revisjonen. Misformet kropp (ukjente nøkler, spørringsparametre, ugyldig `kind`, ugyldig id) er `400 malformed_request`; en ugyldig `Authorization`-header gir `401`/`403` på `request` som på alle grant-ruter (det avslører kun det kallerens eget token, aldri noe om en konto); kode-rutene (`confirm`, `cancel`, `contact/cancel`) ignorerer headeren. Rutene finnes KUN med `JARVIS_MC_RECOVERY=on`; ellers er svaret `404`, identisk med forrige versjon.

### 6.3 Gjenopprettingskontakter (K6)

Databasen har kun en PEKER (`secret_path` + `secret_key`), aldri telefonnummer eller chat-id. Verdien legges i hemmelighetsleverandøren (Infisical) og leses ved utsendelsen. Kontaktens kanaltype MÅ være plattformkanalens (samme legitimasjon).

**Nøkkelnavnet er avledet (fiks-runde 1, B-L1):** `RECOVERY_CONTACT_` + de 16 første store hex-tegnene av SHA-256 over `tenant || 0x1f || person` (plass 0) eller `tenant || 0x1f || person || 0x1f || plass` (plass 1 til 9). To tenanter eller personer deler dermed aldri en nøkkel, en peker kan aldri lese en annen persons hemmelighet (databasens CHECK, leseren og tjenesten håndhever det), og en kontakt under et bytte har sin EGEN hemmelighet (plassene), så den gamle kontakten beholder sin verdi og kan varsles. `ops/nas/recovery.sh contact-add --tenant T --person P --kind telegram` (uten `--secret-key`) velger første ledige plass og SKRIVER UT navnet, også i dry-run: legg verdien hos hemmelighetsleverandøren under det navnet FØR du kjører med `--confirm T`.

Flyt: `contact-add`, så `contact-test` (koden står kun i meldingen til kontakten og er gyldig i 15 minutter) og `contact-confirm --code`; først da er kontakten aktiv. Forsøksgrenser (databasebakte, per kontakt): høyst 3 testmeldinger og 5 gale koder per time (vinduene regnes på databasens klokke), og den 10. gale koden gjør kontakten terminal (`removed`, revisjon `recovery_contact.changed` med årsak `contact_attempts_exhausted`); registrer da en ny. Tilstandene er `pending_test`, `pending_change`, `active`, `superseded` og `removed` (6 lovlige kanter; `superseded` og `removed` er terminale; databasen tillater kun én aktiv og én ventende kontakt per person).

**Å bytte en kontakt er en høyrisikohandling:** den nye kontakten blir `pending_change` og aktiveres først når ALT dette er sant: 24 timer er gått (databasens klokke), testen er bekreftet, OG databasen har BEVIS for at den GAMLE kontakten fikk varselet (`old_contact_notified_at`, satt av databasens klokke etter en vellykket levering; triggeren nekter aktivering uten). Den gamle kontakten får en melding med en engangskode (`rct_...`, kun hash lagres) som avbryter byttet: `POST /recovery/contact/cancel` (`{tenant_id, contact_id, token}`; samme `202`-svar og minstetid som de andre kode-rutene) eller `ops/nas/recovery.sh contact-cancel-change --tenant T --contact rcn-... --code rct_... --confirm T`. Kan den gamle kontakten ikke varsles, avvises byttet (`old_contact_not_notified`; aldri et bytte uten at den gamle kontakten har fått vite det). En prosess som dør mellom opprettelsen og varselet etterlater et bytte uten bevis; sveipet (`tick`, ca. hvert minutt) sender da varselet på nytt med en NY kode (den første ble aldri levert) til det er levert. En kontakt som var aktiv og ble FJERNET siste 24 timer gjør en ny registrering til et bytte (samme 24 timer og varsel til den fjernede): `remove` + `register` er aldri en omvei. Aktiveringen er atomisk: den gamle avløses og den nye aktiveres i samme transaksjon, og treffer ikke «ny -> active» nøyaktig én rad rulles alt tilbake (en tenant står aldri uten aktiv kontakt).

## 7. Succession (nødarv)

Samme tilstandsmaskin, strengere, og ingen rute (kun tjeneste og `ops/nas/recovery.sh succession-*`). Krever `JARVIS_MC_RECOVERY=on` OG eksplisitt aktivering per tenant (`succession-enable`).

- **Start** krever (kontrollert FØR noe opprettes; fast rekkefølge): flagg, aktivering, trigger fra LUKKET liste (`owner_deceased`, `owner_incapacitated`, `owner_unreachable`, `legal_ownership_transfer`, `continuity_drill`), beviskind (`custodian_attestation`, `legal_document_reference`, `independent_contact_confirmation`) og en KORT beviset-referanse (aldri innholdet), at subjektet er en org-eier, minst to aktive custodians, og at ALLE org-eiere har en brukbar kontakt (de får varselet; subjektet får koden for å avbryte). Standard nedkjøling 72 t (gulv 24 t), velges per start og påvirkes ikke av `JARVIS_MC_RECOVERY_COOLING_OFF_S`; levetiden er nedkjølingen + 14 døgn (aldri over 60 døgn).
- **Godkjenning**: to distinkte custodians (distinkte PERSONER og distinkte NØKLER; databasen: unik per person og per nøkkel). Operatøren kan aldri godkjenne en succession; subjektet kan ikke godkjenne sin egen.
- **Fullføring** (`succession-complete --capabilities a,b --days N`): kvorumet kontrolleres på nytt i en transaksjon med radlås (hver godkjenner REVURDERES NÅ: fortsatt aktiv custodian, enheten finnes med samme nøkkel, er ikke tilbakekalt og er fortsatt tillitsfull; ellers teller den ikke og kvorumet er tapt: `quorum_lost`), og en LUKKET mengde capabilities gis til de to godkjennerne: `tenant_data_export`, `backup_verify`, `backup_restore`, `credential_rotation`, `audit_read`, `device_enrollment`. Aldri en rolle eller «alt». HVER tildeling utløper (`capability_expires_at`, 1 til 30 døgn, standard 14); databasen nekter en tildeling uten utløp, over 30 døgn, utenfor en godkjent succession eller til en som ikke godkjente. Tilbakekall: `succession-revoke`. Håndheving av capabilities er MC9 (`DEFERRED`); her utstedes og leses de (`activeCapabilities`).
- **Nødstopp**: `succession-disable` avbryter en åpen succession (gitte capabilities er urørt: bruk `succession-revoke`).
- **Revisjon**: `succession.tenant_enabled|tenant_disabled|custodian_added|custodian_removed|started|completed|capabilities_revoked|simulated` og de generelle `recovery.*`.

### 7.1 Årlig øvelse (`succession-simulate`) og sjekkliste

`ops/nas/recovery.sh succession-simulate --tenant T --subject P [--capabilities audit_read --days 14]` er en TØRRKJØRING: ingen recovery opprettes, ingenting sendes, ingen capability gis; kun en revisjonsrad (`succession.simulated`) og et signal som bevis på at øvelsen ble kjørt. Tidslinjen regnes fra en injisert klokke (`--now`). Alle kontroller er blokkerende: `recovery_flag_on`, `tenant_enabled`, `trigger_valid`, `proof_valid`, `subject_is_owner`, `custodians_min_two`, `custodian_keys_distinct` (to custodians med hver sin betrodde enhet av tillatt type og forskjellig nøkkel), `platform_channel_ready`, `all_owners_notifiable`, `cooling_off_valid`, `capabilities_valid`, `completion_feasible`.

Sjekkliste (hvert år, og etter hver endring i eiere, custodians eller kanal): (1) kjør øvelsen og få `KLAR`; (2) bekreft at hver org-eier har en testet kontakt (`contact-test`/`contact-confirm`); (3) bekreft at hver custodian kan signere fra en betrodd enhet; (4) send testvarselet over plattformkanalen (`ops/nas/security-channel-selftest.sh send`); (5) noter dato og resultat; (6) fjern custodians som ikke lenger skal ha rollen (`succession-custodian-remove`).

## 8. Angrepstre

| Angrep | Hva som stopper det |
|---|---|
| **Uautentisert tjenestenekt (fiks-runde 1, A-HIGH-1/B-H1):** en tredjepart som kjenner (tenant, person) starter en recovery for å nedgradere/utelåse en legitim bruker, eller sperre en nødstart | En uautentisert start nedgraderer og utløper ALDRI noe og teller ikke som `recovery_open` før kontaktinnehaveren har BEKREFTET med en engangskode over den uavhengige kanalen; en ubekreftet start utløper uten effekt (24 t) og kan aldri gå til godkjenning (kontrakt og databasetrigger). «Åpen recovery» leses FØR noe signal (ingen skriveforsterkning). Rategrenser per KLASSE med teller for alle utfall (subjekt 3/døgn, kilde 5/time, tenant 60/time, plattform 120/time, pause 600 s); operatør og succession er unntatt, og en autentisert/operatør-start avløser en ubekreftet uautentisert forespørsel. Det autentiserte avbruddet er fjernet. |
| Kompromittert sesjon starter en recovery-løkke (nedgradere eierens enheter gjentatte ganger, eller få en godkjenning inn) | Rategrenser (autentisert klasse: 5/time per sesjon, 600 s pause), én åpen per subjekt (en andre forespørsel rører ingenting), nedkjøling på databasens klokke, uavhengig varsling til eierens kontakt og plattformen, engangskode for avbrudd, godkjenning kun av org-eier/custodian på betrodd enhet (aldri subjektet), `recovery_open` låser sesjonen (Company Lock). Gjenværende: enhetene forblir `limited` etter en bekreftet og avbrutt recovery til eieren gjenoppretter dem (MC-4a; kjent begrensning, 12). |
| Kontaktbytte-angrep (angriperen bytter gjenopprettingskontakten for å fange varselet) | Bytte = høyrisikohandling: 24 t på databasens klokke + bekreftet test + DATABASE-BEVIST varsel til den GAMLE kontakten (engangskode som avbryter via rute eller CLI; sveipet sender på nytt til levert); `remove` + `register` er et bytte (24 t siden fjerningen); kontaktpekeren er uforanderlig og nøkkelnavnet er avledet av (tenant, person, plass), kun én aktiv per person; testkoden har forsøksgrenser. |
| Token-replay / gjetting | `rct_` (avbryt) og `rcf_` (bekreft), hver 192 bit, kun SHA-256 lagret, engangs (`cancel_token_used_at` og `contact_confirmed_at` uforanderlige), to forskjellige koder (en avbryt-kode bekrefter aldri og omvendt), likt svar for riktig/feil/brukt kode (ingen orakel), per-IP-grense. |
| Tidsløp mot tilbakekalling (godkjenner/enhet tilbakekalles mens en godkjenning verifiseres) | Godkjenningen verifiseres i ÉN transaksjon med radlås på recoveryen og `FOR SHARE` på enheten; andre-enhet-kilden leser alt i ÉN setning; fullføring (én transaksjon med radlås; `FOR SHARE` på radene som avgjør rolle og enhet) sjekker medlemskapet på nytt OG revurderer godkjenneren NÅ (rolle, enhet, nøkkel, tilbakekalling, tillit; `approver_role_lost`, `approver_device_*`; succession: en godkjenning som ikke lenger holder teller ikke i kvorumet, `quorum_lost`). Gjenværende: en revokasjon etter konsumering av en klasse D-godkjenning er MC-7s konsumeringsrekkefølge (12). |
| Konto-enumerering via recovery-endepunktene | Likt svar, lik minstetid, HMAC-kilde, ingen kontoinformasjon i feilsvar. En uautentisert start har ingen effekt på en annen persons enheter (se første rad); SMS-/varselflommen er begrenset av aktiv kontakt-kravet, kvoter per subjekt/kilde/tenant/plattform og at et nektet forsøk aldri sender noe. |
| Custodian-samarbeid (to custodians vil overta) | Krever to distinkte personer OG nøkler, 72 t nedkjøling, varsel til ALLE eiere (subjektet kan avbryte), tidsbegrensede capabilities fra en lukket liste (ingen eierrolle), tilbakekall og nødstopp. |
| Operatør (plattformeier) misbruker godkjenning | Operatøren kan aldri godkjenne en succession; alt revideres (`via: operator_cli`); en vanlig recovery krever uansett nedkjøling og varsel. Operatøren er plattformeieren selv (samme tillit som resten av admin-banen). |
| Kompromittert api/worker | Runtime har KUN SELECT på godkjenninger, succession-oppsett, custodians, capabilities og lock-policyer: den kan hverken forfalske en godkjenning, aktivere succession, utstede en capability eller løsne en lås. |
| Varselkanalen kompromitteres | Plattformkanalen er uavhengig av org-tilkoblinger (MC-13a); per-person-kontakter bruker SAMME legitimasjon og kanaltype (ingen omvei); en feilet levering blokkerer forløpet. |

## 9. Utrulling AV -> observe -> enforce

1. Kjør migrasjonene (`migrate`); begge er expand-only. Migrasjon 167 og 168 ble rettet PÅ STEDET i fiks-runde 1 (de var ikke rullet ut noe sted; ingen ny migrasjon): en utviklings- eller testdatabase som allerede har kjørt en tidligere versjon av dem (sjekksummen er endret) må bygges på nytt; en database som aldri har kjørt dem er upåvirket. Flaggene er AV: ingenting skjer. Migrasjon 168 bygger to delvise indekser på `audit_events`: byggetiden er proporsjonal med tabellen og skriving til `audit_events` venter mens de bygges, så kjør den i et rolig vindu. Sjekk tier-avvikere først (3.1: `list-invalid-tiers`).
2. Sett tier på de eksterne organisasjonene som skal ha lås (`set-tier`), og publiser evt. en strammere policy. Fortsatt ingen effekt (flagget AV).
3. `JARVIS_MC_COMPANY_LOCK=observe` (api og worker; restart). Gjennomgå minst en uke:
   ```sql
   SELECT payload->>'reason' AS reason, payload->>'surface' AS surface, payload->>'tier' AS tier, count(*)
     FROM audit_events WHERE type = 'company_lock.would_deny' AND at > now() - interval '7 days' GROUP BY 1, 2, 3 ORDER BY 4 DESC;
   SELECT type, reason, count(*) FROM audit_events WHERE type LIKE 'approval_prompt.%' AND at > now() - interval '7 days' GROUP BY 1, 2;
   ```
   Hva du ser: hvor ofte en lås ville slått til og hvorfor (`idle_exceeded`, `max_session_exceeded`, `step_up_stale`, `risk_*`). Juster tier/policy til støyen er akseptabel.
4. `JARVIS_MC_COMPANY_LOCK=enforce`. Følg `company_lock.denied` og klientfeil de første dagene. `enforce` kobler også inn andre-enhet-kilden (hvis authority v2 er PÅ).
5. Recovery: sett `JARVIS_MC_RECOVERY=on` først når (a) hver org-eier og hvert subjekt som skal kunne starte recovery uten innlogging har en AKTIV, testet kontakt, (b) plattformkanalen er verifisert, (c) device trust er `observe` eller `enforce`. Test hele løpet mot en testtenant (request, varsel, avbrudd, godkjenning, fullføring) før noen ekte bruk.
6. Succession: `succession-enable` kun for tenanter som trenger det; legg til custodians; kjør øvelsen til `KLAR`.

**Eierhandlinger på NAS-en (alt er NOT VERIFIED til eieren har gjort det):**

- Hent koden og kjør migreringen (`migrate`-tjenesten) som vanlig; kontroller at begge migrasjonene er kjørt (`ops/nas/company-lock.sh status --tenant T` leser tieren og policyen; recovery krever at tabellene finnes, ellers nekter api å starte med flagget PÅ).
- Kjør `ops/nas/recovery.sh contact-add --tenant T --person P --kind telegram` UTEN `--confirm` (dry-run): den skriver ut det avledede kontaktnavnet (`RECOVERY_CONTACT_` + 16 store hex-tegn). Legg kontaktverdien (telefonnummer eller chat-id) i hemmelighetsleverandøren under DET navnet (aldri i `.env`, aldri i repoet), og registrer så kun pekeren med `--confirm T`; deretter `contact-test` og `contact-confirm --code <koden fra testmeldingen>`.
- Plattformkanalen (`JARVIS_SECEVENTS_CHANNEL`, `JARVIS_SECEVENTS_RECIPIENT`, `JARVIS_SECEVENTS_CREDENTIAL`) må være satt og verifisert (`ops/nas/security-channel-selftest.sh`): uten den blir hver recovery `blocked_notification`.
- Sett flaggene i `.env` (se 2) og restart `api` og `worker`. Admin-legitimasjonen (`JARVIS_DB_ADMIN_USER`, `JARVIS_DB_ADMIN_PASSWORD`) trengs kun av `ops/nas/recovery.sh` og leses fra skallets miljø eller en enkel `NAVN=verdi`-linje i env-filen; den ligger aldri i compose-filen.
- Kjør `ops/nas/company-lock.sh` og `ops/nas/recovery.sh` uten `--confirm` først (dry-run viser hva som ville skjedd), og med `--confirm <tenant-id>` for å utføre.
- Sørg for korrekt klokke på NAS-en (NTP): nedkjøling og vinduer regnes på databasens klokke.

## 10. Rollback

Sett flaggene tilbake til `off` (eller fjern dem) og restart api og worker. Tabellene og kolonnen står urørt (eldre kode ignorerer dem); åpne recovery-forløp står i databasen men har ingen rute og ingen sveip, og en `blocked`/åpen rad påvirker ikke noe (Company Lock leser aldri `recovery_requests` når flagget er AV). Ingen data slettes, ingen migrasjon rulles tilbake (forover-only). `succession-revoke` tilbakekaller gitte capabilities uavhengig av flagget.

## 11. Revisjonskoder og signaler

Revisjon (faste felt; aldri token, kontakt, mottaker, kilde eller policyinnhold): `company_lock.would_deny`, `company_lock.denied`, `company_lock.tier_set`, `company_lock.policy_published`, `approval_prompt.issued|rate_limited|suppressed`, `recovery.requested|contact_confirmed|notified|cooling_off|awaiting_approval|approved|denied|cancelled|completed|blocked|expired|rate_limited`, `recovery_contact.changed|activated|change_cancelled`, `succession.*`.

Signaler (porter uten MC-13a-avhengighet; produksjon = strukturerte logglinjer `mc_company_lock_signal` / `mc_recovery_signal`): `lock_denied`, `repeated_deny`, `prompt_rate_limited`, `prompt_suppressed`, `org_switch_denied_repeated`, `risk_source_unavailable`, `policy_unreadable`; `recovery_started`, `recovery_confirmed`, `recovery_cancelled`, `recovery_denied`, `recovery_completed`, `recovery_expired`, `recovery_blocked_notification`, `recovery_rate_limited`, `recovery_conflict`, `recovery_approval_recorded`, `contact_changed`, `contact_change_cancelled`, `succession_started`, `succession_completed`, `succession_simulated`.

**Anbefalte MC-13a-kroker (oppfølger-WP; MC-13a er uendret her):** `recovery_started` og `succession_started` -> regelen `recovery_or_passkey` (kritisk, uavhengig kanal); `recovery_blocked_notification` -> `channel_failure`/`health_alert`; `lock_denied`/`repeated_deny` -> en ny regel for gjentatte låsavslag per (tenant, enhet); `prompt_rate_limited`/`prompt_suppressed` -> en regel for MFA-tretthet; `policy_unreadable` og `risk_source_unavailable` -> `health_alert`; `succession_simulated` med `not_ready` -> en varsel til eieren (en øvelse som feiler skal ikke gå ubemerket).

## 12. Kjente begrensninger, DEFERRED og PARTIAL

- **IdP-passnøkkel-tilbakestilling: `BLOCKED_EXTERNAL`.** Kun port og ærlig «ikke koblet»-adapter (`idp_unavailable`); `new_passkey` og `account_recovery` kan ikke fullføres før en adapter er koblet på (recoveryen står `approved`). `lost_device` fullføres med billett.
- **Kontaktverdier: flatt navnerom hos leverandøren i dag (`PARTIAL`).** Pekeren er `(sti, nøkkel)`, men leseren bruker kun nøkkelnavnet mot Infisical/miljø; MC-5a-hvelvets stibaserte oppslag kobles av MC9. Risikoen er redusert: kun avledede `RECOVERY_CONTACT_<16 hex>`-navn kan leses, og hvert navn er bundet til nøyaktig én (tenant, person, plass) (databasens CHECK, leseren og tjenesten), så en peker kan aldri lese en annen persons eller tenants hemmelighet eller en vilkårlig hemmelighet.
- **Plattformnivå (PLATFORM-scope) recovery/succession og tenant-løs recovery: MC9.**
- **Enheter forblir `limited` etter en BEKREFTET og avbrutt recovery** (MC-4a: gjenoppretting er en eier-handling: `device-trust.sh set-state --to trusted`, én enhet om gangen); det er prisen for å nedgradere. Automatisk gjenoppretting av akkurat de enhetene recoveryen nedgraderte er `DEFERRED` (en ubekreftet uautentisert start har aldri rørt en enhet).
- **Tenantkatalogen i sveipet er kuttet ved 1000** (`jarvis_list_all_tenant_ids` har ingen markør): `catalog_capped` i `mc_recovery_sweep` viser det; paginering er `DEFERRED` til funksjonen utvides.
- **Uten IdP blir `new_passkey` og `account_recovery` stående `approved` og blokkerer personen i opptil 7 døgn** (`BLOCKED_EXTERNAL`): operatøren kan alltid avbryte (`recovery.sh cancel`), og eieren kan avslå; sett ikke recovery PÅ for disse typene i drift før en IdP-adapter er koblet på.
- **Worker har ingen andre-enhet-kilde:** klasse D som krever en andre enhet kan aldri kjøres av jobber (lukket, bevisst).
- **Prompt-hendelsen `superseded`** skrives kun av en menneskeinitiert reprompt (agent-stien avløser aldri et eksisterende prompt).
- **Initiator-vakten** bruker grantets enhet (servereid); selve «godkjenn på en annen enhet»-opplevelsen (UI, push/APNs) er MC11.
- **Etter-konsumering-sjekk av andre enhet** (en revokasjon mellom verifisering og konsumering) følger MC-7s konsumeringsrekkefølge (uendret).
- **Succession-capabilities håndheves ikke ennå (MC9):** de utstedes, utløper, tilbakekalles og kan leses.
- **Nedkjølingens tidsgrunnlag er databasens klokke;** et NAS med feil klokke gir en feil nedkjøling (kjør NTP).
- **Backup:** `org_lock_policies`, `recovery_contacts`, `succession_tenants` og `succession_custodians` er med i Tier-1-backupen; selve forløpene, godkjenningene, varslene, capabilities og prompt-ledgeren er flyktig bevis (`audit_events` er det varige sporet): en restore starter uten åpne forløp.
- **Behandling av personopplysninger:** kontaktverdier lagres ikke i databasen; personreferanser er stored ids; se `docs/security/PROCESSING_INVENTORY.md` (seksjonen for WP-MC4b) og sletting (d395).

## 13. NOT VERIFIED

Alt under er testet kun mot embedded Postgres, falske transporter og falske IdP/kontaktkilder; ingenting er verifisert mot virkeligheten:

- kjøring av `ops/nas/company-lock.sh` og `ops/nas/recovery.sh` på en ekte NAS med docker compose (wrapper-testene bruker en falsk `docker`);
- ekte SMS/Telegram-levering fra recovery (meldingsmalen, tidsavbrudd, flere mottakere, leverandørfeil);
- ekte hemmelighetsleverandør (Infisical) for kontaktverdier og kanal;
- ekte iPhone/Watch/mac/windows/web-enheter som signerer andre-enhet-beviset og godkjenninger (nøkkelformat i drift, klokkeavvik);
- ekte IdP;
- ytelse og samtidighet under last (ledger, risikokilde, sveip);
- migrasjonene mot en stor, ekte database (kun mot fixtures);
- klokkeavvik mellom NAS og enheter.

## 14. Tester

Alt kjøres fra repo-roten (`pnpm exec vitest run <filer>`, maks 2 arbeidere). Testene mot Postgres bruker innebygd Postgres (må kjøres som en vanlig, ikke-privilegert bruker).

| Område | Testfiler |
|---|---|
| Kontrakter (rene regler: tabeller rad for rad, grenser ±1) | `wpmc4b-company-lock`, `wpmc4b-second-device`, `wpmc4b-recovery`, `wpmc4b-recovery-approval`, `wpmc4b-succession` (`packages/contracts/test`) |
| Company Lock (grants, org-bytte, observe/enforce, flagg AV = main) | `wpmc4b-company-lock` (`modules/core/test`), `wpmc4b-company-lock-admin` |
| Distinct-device (a til g, mot ekte Postgres) | `wpmc4b-second-device` |
| Prompt-vern og innhold | `wpmc4b-prompt-ledger`, `wpmc4b-prompt-content` |
| Recovery (tilstandsmaskin, rategrenser, varsling, godkjenning, kontakter) | `wpmc4b-recovery`, `wpmc4b-recovery-admin`, `wpmc4b-recovery-contacts` |
| Fiks-runde 1 (A-HIGH-1/B-H1: bekreftelsesflyten, `already_open` rører ingenting, rategrenser per klasse, Company Lock x recovery; reviewernes prober som permanente tester) | `wpmc4b-fix1-recovery-confirm` |
| Succession | `wpmc4b-succession` (`modules/core/test`) |
| Skjema (167/168: tilstandspar, RLS, privilegier, triggere, gammel data urørt) | `wpmc4b-migration` |
| Backup | `wpmc4b-backup-restore` |
| api: ruter, CLI, oppstart | `wpmc4b-recovery-routes`, `wpmc4b-recovery-cli`, `wpmc4b-recovery-cli-db` (lesekommandoene mot ekte skjema), `wpmc4b-company-lock-cli`, `wpmc4b-startup-wiring` (`apps/api/test`), `wpmc4b-recovery` (`ops/nas/test`, NAS-skriptene) |
| Dette dokumentet | `wpmc4b-runbook` |

Mutanttesting (selvgjenopprettende drivere; hver mutant ødelegger én regel og MÅ felle minst én test): se rapporten for antall drepte og overlevende. Overlevende er enten ekvivalente (forklart) eller testhull (fikset).

## 15. Forslag til beslutninger (IKKE skrevet i delte dokumenter)

**D-forslag:**
- **DV2** (distinct-device): andre-enhet-kilden er `JARVIS_CANONICAL` (`PgSecondDeviceEvidenceVerifier`), kobles kun med `enforce`; en LUKKET enhetstabell med interim-rader (`mac`, `windows`, `web_browser`) til en telefon er utrullet.
- **DV4** (Company Lock): tier-vokabular `standard|elevated|high`, standardterskler som i 3.2, kun-stramme-policy, `observe`-først-utrulling; `standard` = dagens regler (D-41).
- **DV5** (prompt-vern): taket og nedkjølingen i 3.2; agent-stien kan nektes, menneske-stien aldri.
- **DV6** (recovery): nedkjøling 24 t standard (gulv 1 t), uavhengig varsling over MC-13a-transportene, signert godkjenning av org-eier, engangskode for avbrudd, kontaktbytte som høyrisikohandling.
- **DV6-BEKREFT (fiks-runde 1, A-HIGH-1/B-H1):** en uautentisert recovery-start har INGEN effekt (ingen nedgradering, ingen utløp, ikke `recovery_open`) før kontaktinnehaveren BEKREFTER med en engangskode (`rcf_`, `POST /recovery/confirm`) over den uavhengige kanalen; en ubekreftet start utløper etter en kort frist (24 t standard, gulv 1 t, `JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S`) uten å ha rørt noe og kan aldri gå til godkjenning (kontrakt og trigger). Autentisert/operatør-/succession-start er autentisert og nedgraderer ved start på samme transaksjon som raden. Det autentiserte avbruddet er fjernet (token, operatør og eier er de ene veiene). Rategrenser per klasse med teller for alle utfall (HMAC-referanser, avgrenset lager); operatør og succession er unntatt.
- **DV6-NØKKEL (fiks-runde 1, B-L1):** kontaktpekerens nøkkelnavn er AVLEDET av (tenant, person, plass 0-9) og håndheves av databasens CHECK, leseren og tjenesten; plassene gir den gamle og den nye kontakten under et bytte hver sin hemmelighet (et flatt navn per person ville latt bytte-varselet gå til den NYE adressen). Flatt navnerom i hemmelighetslageret er PARTIAL til MC9.
- **DV4-STEPUP (B-M5/A-L5):** et ferskt signert step-up fjerner alle `risk_*`-årsaker (open/switch/resume/request; alle tier); konsekvens: låsen for klasse D-avslag og trust-avslag biter først når step-up er gammelt (elevated 600 s, high 300 s; likhet = gammelt). `risk_source_unavailable` (risikokilden sviktet eller tidsavbrøt) er `step_up_required` i `high` (fail closed) og fail-open med signal i `elevated`.
- **DV5-NEDKJØLING (B-M3):** prompt-nedkjølingen gjelder per (tenant, godkjenner, verktøy, handling), uavhengig av parametre, for alle tier (agent-stien; menneske-stien aldri nektet).
- **DV6-RATE/-AVBRUDD/-FULLFØR (A-HIGH-1, B-M1, A-M1, A-M3):** klassevise rategrenser (operatør og succession unntatt, en autentisert kvote kan ikke brennes av uautentiserte); ingen autentisert avbruddsvei (kun kode, operatør og eier); fullføringen er ÉN transaksjon med radlås (`busy` etter 10 s), godkjenneren revurderes NÅ, og en recovery-billett kan kun bære en ekte brukerenhet.
- **DV4-POLICY/-IDX (A-L4, A-M4):** siste LESBARE policyversjon gjelder (de 20 nyeste vurderes; kode-standarden kun hvis ingen er lesbare); to delvise indekser på `audit_events` for risikotellingen (bygg dem i et rolig vindu, 9 punkt 1).
- **LG7** (succession): to distinkte custodians (personer og nøkler), 72 t nedkjøling, varsel til alle eiere, lukket capability-sett som alltid utløper (høyst 30 døgn), ingen rute.

**Q-forslag (trenger eieren):** (1) tier-vokabularet og navnene (`standard|elevated|high`) og hvilke eksterne organisasjoner som får hvilken tier; (2) standardtersklene i 3.2 (spesielt 15 min maks sesjon for `elevated`, 10 min for `high`); (3) nedkjølingens varighet (24 t vanlig, 72 t succession); (4) kontakt-PII: er pekere i databasen og verdier i Infisical akseptabelt, eller skal verdiene i et eget hvelv (MC9)?; (5) hvem er custodians, og skal en jurist/tredjepart kunne være det?; (6) skal en uautentisert recovery-start krevre en aktiv kontakt (som nå), eller også tillate operatørstartet uten?; (7) bekreftelsesfristen for en uautentisert start (24 t standard, 1 t gulv, 7 døgn tak) og om en bekreftet-og-avbrutt recovery automatisk skal gjenopprette enhetene den nedgraderte (i dag en eier-handling, `DEFERRED`); (8) kvotene per klasse (subjekt 3/døgn, kilde 5/time, tenant 60/time, plattform 120/time, pause 600 s); (9) tenantkatalogen i sveipet er begrenset til 1000 (en markør i `jarvis_list_all_tenant_ids` eller en egen katalogfunksjon for tenanter med åpne recoveries; krever en delt migrasjon); (10) en andre-enhet-kilde i worker (i dag kan klasse D som krever en andre enhet aldri kjøres av en jobb: fail closed).

**Ledger-/matriselinjer:** DV2 (distinct-device) = BUILT, DORMANT (testet mot ekte Postgres; interim-enheter); DV4 (Company Lock) = BUILT, DORMANT (observe/enforce); DV5 (prompt-vern) = BUILT, DORMANT; DV6 (recovery) = BUILT, DORMANT, IdP-delen BLOCKED_EXTERNAL; LG7 (succession) = BUILT, DORMANT (ingen rute; capabilities ikke håndhevet før MC9). Alle: NOT VERIFIED mot NAS/ekte enhet/ekte kanal/IdP.
