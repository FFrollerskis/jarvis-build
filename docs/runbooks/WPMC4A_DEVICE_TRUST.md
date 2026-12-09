# WP-MC4a: device trust (tillitstilstand, posture og «logg ut alle enheter») (HF3 MC-4 del a)

**Status (2026-12-04): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES - IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.** Alt er `DORMANT` bak flagget `JARVIS_MC_DEVICE_TRUST` (`off` er standard); **flagg AV = main** for kode, SQL-setninger og responsformer (differensialtester som låser de eksakte setningene). **Databasen er et unntak** (se §9): vaktene fra migrasjon 163 gjelder uansett flagg, og hver tilbakekalling skriver nå én historikkrad og én revisjonsrad (`device.trust_changed`) også med flagget AV.
Branch `claude/wp-mc4a-device-trust` (stablet på MC-3; base `origin/main` etter MC-3). Migrasjon **163** (expand-only; 164-169 er ubrukt). `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen leverandør, ingen connector, ingen SDK, ingen ny pakke (D-64: device trust er `JARVIS_CANONICAL`; posture-KILDER (MDM, plattformattestering) kommer inn bak porten `DevicePostureSource` og er `EXTERNAL`/`DEFERRED`).
Beslutninger: lead-beslutningene D-497; forslag til nye D-/Q-/ledger-oppføringer står i sluttrapporten (denne grenen rører ikke de delte dokumentene).
Statusord: LUKKET HER / PARTIAL / DEFERRED / NOT VERIFIED.

**Fiks-runde 1 (to uavhengige reviews, 2026-12-04) er innarbeidet og testet mot embedded Postgres** (`wpmc4a-fix1-*`; fortsatt kun migrasjon 163, rettet på stedet fordi den ikke er anvendt noe sted): (A-H1) historikken har ingen øvre grense på `device_id` (en enhet med lang id kunne ikke tilbakekalles) og en drift-vakt sammenligner hver CHECK mot oppstrøms grammatikk; (B-H1) `device_proof`-innrulling (`/devices/register`) vurderer den autoriserende enhetens tillit (klasse D); (A-M1) årsaksmodellen: en ny begrensende hendelse på en allerede begrenset enhet registreres og kan aldri løftes av posture; (A-M2) id-oppslag er like vide som innrullingen; (B-M1) nødknappen laster enhetene i to omganger; (A-L1) posture-evidensen er monoton på observasjonstid; (B-L1) `catalog_truncated`; (B-L2) observe-revisjonen er best effort; (B-L3) ukjent tenant er en feil; (MC3) `switch_ref` kan aldri bli et kortnummer. Detaljer og ærlige begrensninger står i §2-§5, §8, §9 og §12.

## 1. Oversikt

| Krav | Status | Kode | Test |
|---|---|---|---|
| K1 D-64-port: device trust er Jarvis-kanonisk; posture-kilder bak `DevicePostureSource` (ingen SDK, ingen leverandør) | LUKKET HER; **ekte attestering/MDM er EXTERNAL/DEFERRED** (§12) | `packages/contracts/src/device-trust.ts` | `wpmc4a-device-trust` (contracts) |
| K2 skjema (expand): `devices`-kolonner, `device_posture_evidence`, append-only `device_trust_events`, databasevakter | LUKKET HER (kun migrasjon 163; MC-8a `ORG_OWNED`; erasure-/behandlingsregister oppdatert; fiks-runde 1: ingen CHECK strengere enn oppstrøms skrivere, drift-vakt) | `modules/core/src/db/migrations/163_device_trust.sql` | `wpmc4a-migration`, `wpmc4a-fix1-migration`, `wpmc4a-fix1-grammar-drift`, `wpmc4a-fix1-db-guards`, `wpmc4a-fix1-lock-order` (core) |
| K3 additive, strenge kontrakter (tilstand, kilde, årsak, evidens, policy, signal, porter), klientsikre avslagsgrunner | LUKKET HER | `packages/contracts/src/{device-trust,session-grant,org-session,voice-authority}.ts` | `wpmc4a-device-trust` (contracts) |
| K4 ren tilstandsmaskin, vaktet tjenestesti og signalport (+ testsink) | LUKKET HER | `modules/core/src/services/device-trust-service.ts`, `modules/core/src/testing/device-trust-sink.ts` | `wpmc4a-trust-service` (core) |
| K5 observe -> enforce i utstedelse, `verify`, org-switch (grants) og `device_proof`-innrulling (`/devices/register`, fiks-runde 1) | LUKKET HER; **`approverFor` (klasse D-godkjenninger og signert bildeopplasting: to konsumenter) er BEVISST uendret = PARTIAL (MC-7)** | `modules/core/src/services/{device-trust-gate,session-grant-service,device-authority,org-session-service,channel-session-authority,device-enrollment-service}.ts` | `wpmc4a-enforcement`, `wpmc4a-off-differential`, `wpmc4a-fix1-enroll-trust`, `wpmc4a-fix1-surfaces` (core) |
| K6 «logg ut alle enheter» (nøkler, grants, bekreftelser, billetter) + verktøy + NAS-CLI | LUKKET HER (verktøyene finnes kun med flagget PÅ) | `modules/owner-controls/src/revoke-all.ts`, `modules/executive/src/{service,transport}.ts`, `apps/api/src/{device-trust-cli,device-trust-main}.ts`, `ops/nas/device-trust.sh` | `wpmc4a-revoke-all`, `wpmc4a-revoke-all-tool`, `wpmc4a-revoke-all-structure`, `wpmc4a-fix1-revoke-all`, `wpmc4a-fix1-revoke-all-catalog`, `wpmc4a-fix1-long-id` (owner-controls), `wpmc4a-revoke-all` (executive), `wpmc4a-device-trust-cli`, `wpmc4a-fix1-cli` (api) |
| K7 posture-innsamling (klient-rapport, server-observert, kilde bak port) | LUKKET HER som INTERN tjeneste; **ingen api-rute kaller den ennå = PARTIAL** | `modules/core/src/services/device-posture-service.ts` | `wpmc4a-posture-service`, `wpmc4a-fix1-posture-order`, `wpmc4a-fix1-trust-causes`, `wpmc4a-fix1-observe` (core) |
| K8 ÉN ny flagg, lest én gang, ukjent verdi stopper api OG worker; compose/env uten annen endring | LUKKET HER | `apps/api/src/device-trust-wiring.ts`, `apps/api/src/{main,worker-main}.ts`, `infra/local/service-env.mjs` | `wpmc4a-startup-wiring` (api) |
| K9 revisjonskoder (`device.trust_changed`, `device.trust_would_deny`, `device.trust_denied`, `device.posture_recorded`, `owner_controls.devices_revoked_all`) | LUKKET HER (MC-13a-kroker er kun markert, §10) | `packages/contracts/src/device-trust.ts`, `modules/core/src/db/migrations/163_device_trust.sql` | `wpmc4a-enforcement`, `wpmc4a-migration`, `wpmc4a-revoke-all` |
| K10 programindeks og K7e/K7f | LUKKET HER (komponentskjervene kjenner filene og migrasjon 163; nye (fil, tabell)-par er klassifisert) | `config/program/components/core.{identity,contracts,db-foundation,owner-controls}.json`, `modules/core/test/fixtures/secret-sink-baseline.json` | `wpsec2-sink-guard`, `program-index` (contracts) |
| K11 runbook (dette dokumentet) | LUKKET HER | `docs/runbooks/WPMC4A_DEVICE_TRUST.md` | `wpmc4a-runbook` (core) |
| Mutanter (krav: minst 40) | LUKKET HER (§11) | - | - |

## 2. Tilstandsmaskinen

En enhet har nøyaktig én av tre tilstander (`devices.trust_state`): **`trusted`**, **`limited`** (kun lesing, se §3) og **`revoked`** (terminal). Tilstanden endres ALDRI av enheten selv.

| Kant | Hvem kan | Merknad |
|---|---|---|
| `trusted -> limited` | `owner`, `posture_policy`, `signal` | nedgradering (årsakene under) |
| `limited -> trusted` | `owner`; `posture_policy` KUN når den nåværende begrensningen selv skyldes posture (`app_version_below_minimum`/`os_version_below_minimum`) OG med fersk IKKE-klient-evidens | et `signal` kan aldri gjenopprette; klient-oppgitt evidens kan aldri gjenopprette; en eier- eller signalbegrensning løftes aldri av posture (databasevakt `device_trust_posture_cannot_restore`, tjenestekode `posture_cannot_restore`) |
| `limited -> limited` (fornyet begrensning, fiks-runde 1) | `owner`, `signal` (aldri `posture_policy`) | tilstanden er den samme, men årsaken er ny: `changed: false`, `restated: true`, én historikkrad (`limited>limited`) og én revisjon (`device.trust_changed`); se «Årsaksmodellen» under |
| `trusted -> revoked`, `limited -> revoked` | kun nøkkeltilbakekallingen (`revoked_at` settes; kilde `revocation`) | tilstanden FØLGER nøkkelen, aldri omvendt |
| `revoked -> *` | ingen | terminal: ny innrulling krever en NY nøkkel (billett) |
| en tilstand til seg selv | ingen overgang | idempotent: `changed: false` (uten spor), UNNTATT en ny begrensende hendelse fra `owner` eller `signal` mot en enhet som allerede er `limited` (raden over) |

**Aktører** (`DEVICE_TRUST_ACTORS`): `device` (alltid nektet), `owner` (alle lovlige kanter; krever `person:<id>` som hvem), `posture_policy` (nedgradering; gjenoppretting kun med ikke-klient-evidens), `signal` (kun nedgradering), `revocation` (kun `-> revoked`).

**Kilder og årsaker** (`trust_state_source` x `trust_reason_code`; nøyaktig disse 16 kombinasjonene er lovlige, speilet av CHECK-en `devices_trust_triple_ck` og gått gjennom i sin helhet av `wpmc4a-migration`):

| Kilde | Tilstand | Årsakskoder |
|---|---|---|
| `default` | `trusted` | `initial_enrollment` (ny enhet) |
| `migration` | `trusted` / `revoked` | `backfill_active`, `backfill_revoked` (bakfyllingen i 163) |
| `owner` | `limited` / `trusted` | `owner_downgraded`, `owner_restored` |
| `posture_policy` | `limited` / `trusted` | `app_version_below_minimum`, `os_version_below_minimum`, `posture_restored` |
| `signal` | `limited` | `recovery_started`, `login_anomaly`, `stepup_anomaly`, `org_tamper_suspected` |
| `revocation` | `revoked` | `key_revoked`, `legacy_null_key`, `owner_revoked`, `revoke_all` |

`owner_revoked` er en lovlig årsak i den lukkede listen (databasevakten godtar den når `jarvis.device_trust_reason` settes), men INGEN kode setter den i dag: en eier-initiert `revoke_device` gir `key_revoked` (den eksisterende stien er uendret, flagg AV = main). `revoke_all` settes av «logg ut alle enheter» (§8).

**Tre lag (forsvar i dybden):** (1) den rene funksjonen `trustTransitionAllowed` (contracts); (2) den vaktede tjenestestien `DeviceTrustService.transitionOn` (låser enhetsraden `FOR UPDATE`, setter tillatelsen transaksjonslokalt og nullstiller den straks); (3) databasen: CHECK-ene (`devices_trust_triple_ck`, `devices_trust_revoked_sync_ck`: `trust_state = 'revoked'` <=> `revoked_at IS NOT NULL`) og triggerne `devices_trust_insert_guard`, `devices_trust_guard` og `devices_trust_event_writer`.
Databasevakten gjelder uansett kodevei (også en rå `UPDATE`): uten transaksjonsvariabelen `jarvis.device_trust_change = 'on'` avvises HVER endring av tilstand eller metadata; tidspunktet settes av serveren; en endring av `revoked_at` gjør tilstanden `revoked` av seg selv (også for eldre kodeveier som `revokeDeviceKeyOn`). Hver endring av `trust_state` (og hver fornyet begrensning) gir nøyaktig én rad i `device_trust_events` (append-only, også for admin) og én revisjonsrad (`device.trust_changed`).
**Hva databasevakten IKKE er (ærlig, A-L2):** tillatelsesvariabelen `jarvis.device_trust_change` kan settes av runtime-rollen selv (samme mønster som `jarvis.device_kind_change` i WP-S1). Vakten er en grense mot FEILKODING og mot en glemt kodevei, IKKE mot en kompromittert runtime: en runtime med variabelen kan fritt flippe `trusted` <-> `limited` på enheter i EGEN tenant (med valgfri `person:<id>`-attribusjon). Det som holder selv da: `revoked` er terminal (ingen vei tilbake, heller ikke med tillatelse), historikken kan ikke slettes eller endres (heller ikke av admin), `device_trust_events` kan ikke forfalskes (innsettingsvakten krever at hendelsen beskriver enhetens faktiske tilstand og kjeder seg på forrige), og hver endring er synlig i revisjonen.

**Årsaksmodellen (fiks-runde 1, A-M1/A-L2).** Kolonnene `trust_state_source`/`trust_reason_code` på en `limited` enhet er den SISTE begrensende hendelsen; historikken (`device_trust_events`) har dem alle. En ny begrensende hendelse fra `owner` (`set-state --to limited`, `owner_downgraded`) eller `signal` mot en enhet som ALLEREDE er `limited` (f.eks. av posture) er ingen tilstandsendring, men en ny årsak: den registreres (`limited>limited` i historikken, `device.trust_changed` med `from` = `to` = `limited`, `restated: true` i tjenesteutfallet, og `restated` i signalresultatet) og erstatter posture-årsaken, slik at posture aldri kan løfte begrensningen. Posture kan KUN gjenopprette en begrensning som selv skyldes posture; en eier- eller signalbegrensning løftes bare av eieren (`set-state --to trusted`). Posture kan aldri fornye en begrensning (en posture-vurdering mot en allerede begrenset enhet endrer ingen årsak og skriver ingen historikkrad; den står i `device.posture_recorded` med `below_minimum`). Hver gjentatt hendelse (også en identisk gjentakelse) gir sin egen rad: en signalprodusent (MC-4b/MC-13a) må selv avgrense frekvensen.

## 3. Hva `limited` betyr

`limited` er etter TABELLEN en **kun-lese-tilstand**: enheten kan holde et lesegrant (klasse A), men ingen høyere styrke. **Ærlig (fiks-runde 1, B-I1): i praksis betyr `limited` «ingen sesjon».** Alle grants som utstedes på et enhetsbevis er `signed` (`ChannelSessionAuthority` og `VoiceSessionAuthority` utsteder aldri `passive`), og `signed` er klasse D: en `limited` enhet får derfor ikke noe nytt grant i `enforce`, og et grant utstedt før nedgraderingen nektes i `verify`. Et lesegrant (`passive`) for en `limited` enhet er oppnåelig kun hvis en senere pakke (MC-7/MC-4b) utsteder `passive` grants. Gjenoppretting er derfor en eier-handling mot NAS-en (`set-state --to trusted`: admin-databasetilgang, ingen sesjon eller enhet trengs), og den virker også for enheter nedgradert av et signal. En `limited` enhet kan heller ikke bytte organisasjon (`step_up_required`: den kan ikke levere step-up).

| Tilstand | A (`passive`: lesing) | B (`active`) | C | D (`signed`) |
|---|---|---|---|---|
| `trusted` | `allow` | `allow` | `allow` | `allow` |
| `limited` | `allow_limited` | `deny` | `deny` | `deny` |
| `revoked` | `deny` | `deny` | `deny` | `deny` |

Tabellen er `DEVICE_TRUST_CLASS_TABLE` (contracts; den eneste kilden: MC-7 forbruker den) og leses rad for rad av testen. **Styrke -> klasse** for et grant (`classForAuthStrength`): `passive` = A, `active` = B, `signed` = D, ukjent styrke = D (fail closed). Et grant tillates når utfallet er `allow`, eller `allow_limited` for klasse A (`trustDecisionAllowsGrant`).
Praktisk følge for en `limited` enhet: den kan ikke få eller bruke en `active` eller `signed` sesjon (ingen klasse B/C/D-handlinger: aldri klasse D, aldri finans, aldri nye connections, og den kan ikke vitne for en innrulling, se §5); eieren gjenoppretter den eksplisitt (`set-state --to trusted`, §8), eller en posture-nedgradert enhet gjenopprettes av en ny, ikke-klient posture-observasjon (en eier- eller signalbegrensning gjenopprettes kun av eieren). Klasse C finnes i tabellen for MC-7 og kommer ikke ut av grant-styrkene.

## 4. Posture-evidens og nedgraderingsregler

**Evidens** (`device_posture_evidence`, én rad pr (enhet, type, kilde); en ny observasjon fra samme kilde ERSTATTER den forrige, så raden aldri vokser. **Fiks-runde 1 (A-L1): beviset er monotont på observasjonstid:** en ny rad erstatter den lagrede kun når dens `observed_at` ikke er ELDRE (`observed_at >= lagret`); en forsinket, eldre observasjon (en kilde som svarer i feil rekkefølge) avvises, telles i `rejected` og kan aldri gjenopprette en enhet på eldre bevis):

| Type | Verdi (kort, validert, aldri fritekst) | Tillatte kilder | Levetid |
|---|---|---|---|
| `app_version` | punktdelt tall (maks fire deler) | `client_reported`, `server_observed`, `attested` | 7 døgn |
| `os_version` | `familie:versjon` (`ios`, `ipados`, `macos`, `watchos`, `windows`, `linux`, `android`, `other`) | `client_reported`, `server_observed`, `attested` | 7 døgn |
| `attestation` | `passed` / `failed` | kun `attested` | 1 døgn |
| `enrollment_method` | `enrollment_ticket`, `trusted_provisioning`, `device_proof` | kun `server_observed` | 365 døgn |
| `last_seen` | `seen` | kun `server_observed` | 1 døgn |

**Kildestyrke** (`POSTURE_SOURCE_RANK`): `client_reported` (1) < `server_observed` (2) < `attested` (3). En klient kan KUN oppgi versjoner om seg selv (`recordClientReport`: lav tillit alene, rategrense 6 pr 60 sekunder pr enhet, streng validering; en ugyldig rapport avvises i sin helhet). Evidensen gjelder så lenge `expires_at > nå`: **utløpsøyeblikket selv er utløpt** (grensen er testet ±1 ms).
**Innrullingsmåten er utledet, ikke lagret:** `devices.device_kind_source` = `enrollment_ticket` eller `trusted_provisioning` (en type bestemt av en eier-handling eller server-kode, WP-S1) gir server-observert `enrollment_method` uten klientsamarbeid; `legacy_label` og `unclassified` gir ingen evidens.

**Standardpolicy** (`DEFAULT_DEVICE_TRUST_POLICY`):

| Klasse | Påkrevd evidens | Svakeste kilde | Mangler/utløpt |
|---|---|---|---|
| A | ingen | `client_reported` | `allow_limited` (ikke i bruk uten krav) |
| B | ingen | `client_reported` | `allow_limited` (ikke i bruk uten krav) |
| C | `enrollment_method` | `server_observed` | `allow_limited` |
| D | `enrollment_method` | `server_observed` | `deny` |

Mangler evidensen helt er den interne årsaken `device_posture_missing`; finnes den kun utløpt er den `device_posture_stale` (kan ikke oppstå med standardpolicyen: den utledede innrullingsmåten utløper aldri). **Konsekvens ved enforce:** en `signed` sesjon (klasse D) krever verifisert innrullingsmåte; en enhet hvis type kommer fra en gammel etikett (`legacy_label`/`unclassified`) kan ikke få en `signed` sesjon før den er innrullet på nytt (se §7 steg 2).

**Nedgraderingsregler** (deterministiske, ingen LLM): (a) fersk `app_version` under konfigurert minimum og (b) fersk `os_version` under minimum for sin familie gir `trusted -> limited` (kilde `posture_policy`, årsak `app_version_below_minimum`/`os_version_below_minimum`); (c) signaler (`recovery_started`, `login_anomaly`, `stepup_anomaly`, `org_tamper_suspected`) nedgraderer via porten `DeviceTrustSignalSink` (`DeviceTrustService.handle`: omfang enhet/person/tenant, aldri gjenoppretting, tilbakekalte røres aldri). Gjenoppretting etter en posture-nedgradering krever fersk ikke-klient-evidens for NETTOPP typen som utløste den og at INGEN fersk evidens (heller ikke en gammel klient-rapport) fortsatt er under minimum. En eier- eller signal-nedgradering gjenopprettes aldri av posture (fiks-runde 1, A-M1: dette gjelder nå uansett rekkefølge; en eier-/signalhendelse som kommer ETTER en posture-nedgradering erstatter årsaken og registreres, se §2 «Årsaksmodellen», og databasevakten krever at en posture-gjenoppretting forutsetter en posture-begrensning).
**DEFERRED: konfigurasjonskilde for minimumsversjoner.** Regel (a)/(b) er implementert og testet med en eksplisitt policy, men standardpolicyen har INGEN minimumsversjoner (`min_app_version: null`, `min_os_version: {}`): det finnes ingen miljøvariabel eller tabell som setter dem (kun ÉN ny flagg er tillatt i denne pakken). Uten en kilde skjer ingen versjonsbasert nedgradering i drift; signalene og eierhandlingen er de aktive nedgraderingsveiene.

## 5. Håndheving: observe og enforce

Samme vurdering (`evaluateGrantTrust`) brukes overalt; klassen følger grantets styrke. Faktaene (tilstand, typekilde, lagret evidens) leses i ÉN setning på kallerens transaksjon, etter at enhetsraden er låst der det finnes en lås.

| Flate | Hva som vurderes | `observe` | `enforce` |
|---|---|---|---|
| Utstedelse (`authorizeProvenDevice`, `ChannelSessionAuthority`, `VoiceSessionAuthority` via `SessionGrantService.issueOn`) | enhetens tillit mot grantets styrke, FØR noe skrives | `device.trust_would_deny` (decision `ALLOW`), alt som før | hele transaksjonen (også sesjonsraden) rulles tilbake; `device.trust_denied`; klienten får `reauthorization_required` |
| `SessionGrantService.verify` (hver forespørsel; to egne enkeltsetnings-SQL-varianter, med og uten org-sesjoner; ingen radlås) | tilstanden slik den står NÅ mot grantets styrke | `device.trust_would_deny` (dedupet: høyst én rad pr 5 minutter pr enhet/klasse/årsak pr prosess) | `device.trust_denied` + den vanlige `session_grant.denied`; et grant utstedt FØR en nedgradering lever ikke ut levetiden sin |
| Org-switch (målets enhet, `surface: switch`) | samme gate via `issueOn` | revisjon uten endring | `switch_denied` (`target_authorization_failed`, fast detalj i revisjonen) |
| `device_proof`-innrulling (`POST /devices/register`, `DeviceEnrollmentService.enroll`, `surface: enroll`; fiks-runde 1, B-H1) | den AUTORISERENDE enhetens tillit mot klasse D (å vitne for en enhet med en signert utfordring er `signed`), etter `lockDeviceKeyOn` under SAMME radlås som nøkkelen, FØR noe skrives (også for å vitne for seg selv og for å opprette en NY enhet) | `device.trust_would_deny` (decision `ALLOW`, på den autoriserende enheten), innrullingen gjennomføres som før | hele transaksjonen rulles tilbake (ingen nøkkelendring, ingen grants rørt): klienten får `authorizing_device_proof_invalid` (som for et ugyldig bevis, aldri hvorfor); revisjonen har `device.enrollment_denied` (intern nyttelast) og `device.trust_denied` på den autoriserende enheten |
| Billett-innrulling (`enrollment_ticket`) | vurderes ALDRI (en eier-handling på NAS-en uten autoriserende enhet) | - | - |
| Klasse D-godkjenninger (`PgDeviceRegistry.approverFor`, konsument 1: `modules/policy/src/approval-verifier.ts`) | **IKKE vurdert (bevisst: ingen endring i approval-/policykode, MC-7)** | - | - |
| Signert bildeopplasting (`PgDeviceRegistry.approverFor`, konsument 2: `modules/vision/src/capture.ts`; fiks-runde 1, B-I3) | **IKKE vurdert (PARTIAL, MC-7):** en `limited` enhet kan fortsatt signere en opplasting | - | - |

**Flatene er kartlagt systematisk** (fiks-runde 1): `wpmc4a-fix1-surfaces` skanner produktkoden etter hvert kall til primitivene som autoriserer på en enhet (`verifyChallenge`, `lockDeviceKeyOn`, `lockEnrollmentTargetOn`, `issueOn`, `approverFor`) og feller testen hvis en NY fil kaller dem uten å være klassifisert `COVERED` eller `PARTIAL` (og, hvis `PARTIAL`, stå ved filsti i denne runbooken). Dekket: utstedelse (kanal og tale), `verify`, org-switch og `device_proof`-innrulling. Delvis: de to `approverFor`-konsumentene.
**`observe` er best effort (B-L2):** `device.trust_would_deny` skrives i et savepoint på kallerens transaksjon; en feil i revisjonsskrivingen (trigger, lås, disk) rulles tilbake til savepointet, telles (`trustObservationFailureCount`) og SVELGES, så utstedelse, `verify` og innrulling gir samme svar som med flagget AV. `enforce` er derimot fail-closed på revisjon: en `device.trust_denied` som ikke kan skrives gir et unntak (kallet avvises; aldri en stille «ok»).
**`enforce` skriver to revisjonsrader pr nektet `verify` (B-I6):** `device.trust_denied` og den vanlige `session_grant.denied`, uten dedupe (hver forespørsel med et grant fra en nedgradert enhet; grensen er per-IP-grensen foran). Det er bevisst: MC-13a-kroken «gjentatte `device.trust_denied` fra samme enhet» teller dem. `observe`-raden i `verify` er dedupet (høyst én pr 5 minutter pr enhet, klasse og årsak, og pr prosess).

**Klientsikkert:** klienten får ALDRI hvorfor. De fire interne årsakene (`device_trust_limited`, `device_trust_revoked`, `device_posture_missing`, `device_posture_stale`) blir alle `reauthorization_required` (`clientSafeGrantReason`); kun revisjonen bærer den interne årsaken. Ingen orakel for enhetens tilstand eller postureregler.
**Fail closed:** manglende fakta (enheten finnes ikke eller er usynlig under RLS) er `revoked`; en ukjent tilstand, klasse eller styrke gir aldri mer tillit enn en kjent (ukjent styrke = klasse D); en ukjent modus i tjenestekonstruktøren er `enforce`. **`revoked` håndheves ALLTID** (også i observe): en tilbakekalt enhet har ingen nøkkel og ingen levende grants (§8).
**Nedgradering i observe endrer ingenting:** observe skriver kun `device.trust_would_deny`; ingen grant nektes, ingen respons endres.

## 6. Flagg og oppstart

- **`JARVIS_MC_DEVICE_TRUST`**: eksakt `off`, `observe` eller `enforce` (ingen trim, ingen store bokstaver). **Usatt og tom streng er `off`** (compose sender tom streng for en usatt variabel). Leses ÉN gang per prosess (`apps/api/src/device-trust-wiring.ts`: api og worker). Dette er den ENESTE nye miljøvariabelen i pakken.
- **En ukjent verdi** (en skrivefeil som `Enforce`, `true`, `observ`) er en **ugyldig konfigurasjon**: `api` og `worker` **nekter å starte** (exit 1, `mc_device_trust_config_invalid_refusing_to_start`, kun problemkoden `device_trust_mode_invalid`, aldri verdien). En skrivefeil kan dermed aldri ende som en stille `off` (ingen håndheving) eller en stille `enforce`.
- **PÅ** (`observe`/`enforce`): `api` sjekker at migrasjon 163 er kjørt (kolonnene og `device_posture_evidence` finnes; ellers `mc_device_trust_startup_failed_refusing_to_start`: kjør `migrate`). Loggen ved vellykket oppstart er `mc_device_trust_enabled` (med `mode`). `SessionGrantService` får gaten, og verktøyene `owner_controls.revoke_all_devices` og `executive.revoke_all_devices` registreres.
- **AV betyr:** ingen databaselesing ved oppstart, tomme objekter spredt inn i `SessionGrantService` og verktøyvalgene (prosessen er identisk med main), `authorizeProvenDevice`/`issueOn`/`verify` kjører NØYAKTIG de gamle setningene (ordrett SQL låst av `wpmc4a-off-differential`), ingen nye verktøy og ingen ny revisjonsrad. Databasevaktene fra 163 gjelder likevel (de holder `trust_state` i takt med `revoked_at`).
- Compose videresender variabelen til api og worker (`infra/local/service-env.mjs`, generert compose); `.env.example` har den kommenterte linjen.

## 7. Utrulling AV -> observe -> enforce (steg for steg) og eierhandlinger

Rekkefølgen er bevisst. Alt under er **eierhandlinger mot NAS-en og IKKE utført (NOT VERIFIED)**. Gå ikke videre før revisjonen mellom trinnene er gjennomgått.

1. **Oppdater** (som alltid, `NAS_UPDATE_HF1_HF2.md`): `git pull`, `sudo docker compose --env-file .env -f infra/local/docker-compose.yml up -d --build`. `migrate` anvender 163 (navnebasert). Flagget er fortsatt AV: **atferden er uendret**. Kontroller bakfyllingen (read-only):
   `SELECT trust_state, trust_state_source, trust_reason_code, count(*) FROM devices GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;` - forventet: ikke-tilbakekalte enheter er `trusted / migration / backfill_active`, tilbakekalte er `revoked / migration / backfill_revoked`. Historikken har én rad pr enhet («historikk starter her»): `SELECT count(*) FROM device_trust_events WHERE from_state IS NULL;`.
2. **Gjennomgå enhetstypene (forutsetning for enforce):** en `signed` sesjon krever verifisert innrullingsmåte (§4). Finn enhetene som ikke har det:
   `SELECT tenant_id, person_id, device_id, device_kind, device_kind_source FROM devices WHERE revoked_at IS NULL AND public_key_pem IS NOT NULL AND device_kind_source NOT IN ('enrollment_ticket', 'trusted_provisioning') ORDER BY 1, 2, 3;`
   Hver rad må rulles inn på nytt med en billett (`ops/nas/enroll-device.sh`, se `docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md`), ellers kan den ikke få en `signed` sesjon i enforce, og (fiks-runde 1, B-H1) heller ikke vitne for en `device_proof`-innrulling av en annen enhet eller seg selv. **Sørg for minst én verifisert enhet du kan komme inn med FØR enforce** (ellers kan du låse deg ute).
3. **Sett `JARVIS_MC_DEVICE_TRUST=observe`** i `.env` og `up -d api worker`. Forventet i loggen: `mc_device_trust_enabled`. Atferden er uendret; kun revisjon tilkommer.
4. **Observer i minst en uke med vanlig bruk** og gjennomgå «ville nektet»:
   `SELECT payload->>'surface' AS flate, payload->>'class' AS klasse, reason, count(*) AS antall, count(DISTINCT device_id) AS enheter, min(at) AS first_at, max(at) AS last_at FROM audit_events WHERE type = 'device.trust_would_deny' GROUP BY 1, 2, 3 ORDER BY antall DESC;`

   | Rad | Betydning | Eierhandling før enforce |
   |---|---|---|
   | `device_posture_missing`, klasse `D` | en `signed` sesjon (eller, flate `enroll`, en `device_proof`-innrulling) for en enhet uten verifisert innrullingsmåte | rull enheten inn på nytt (steg 2) |
   | `device_trust_limited`, klasse `B` eller `D` | enheten er `limited` og ber om en sterkere sesjon | forventet hvis du nedgraderte den; ellers se historikken (`SELECT * FROM device_trust_events WHERE device_id = '<id>' ORDER BY event_id;`) og gjenopprett |
   | `device_trust_revoked` | enheten er tilbakekalt, eller faktaene kunne ikke leses | forventet etter en tilbakekalling; ellers undersøk |

   En `limited` enhet med `passive` (klasse A) gir aldri en rad: lesing er tillatt.
5. **Test på en TEST-tenant (ikke produksjon) før enforce:** `ops/nas/device-trust.sh set-state --tenant tenant-<test> --device <id> --to limited --confirm tenant-<test>` (uten `--confirm` er det en dry-run); bekreft i observe at det skrives `device.trust_would_deny` ved en `active`/`signed` sesjon; gjenopprett med `--to trusted`.
6. **Sett `JARVIS_MC_DEVICE_TRUST=enforce`** og `up -d api worker`. Bekreft på test-tenanten at en `limited` enhet nektes (`reauthorization_required` til klienten) og at revisjonen har `device.trust_denied`:
   `SELECT at, device_id, reason, payload FROM audit_events WHERE type = 'device.trust_denied' ORDER BY at DESC LIMIT 50;`
7. **Låst ute?** Gjenopprett en `limited` enhet med `ops/nas/device-trust.sh set-state ... --to trusted --confirm tenant-<slug>` (kjøres på NAS-en med admin-tilgang, ikke via en sesjon). En enhet som mangler verifisert innrullingsmåte rulles inn på nytt (steg 2). Rollback er flagget AV (§9). **Lock-out-risiko (B-I9):** en billett-re-innrulling av en `limited` enhet gjenoppretter IKKE tilliten (innrullingens upsert rører aldri tillitskolonnene): det er bra for inneslutning, men eieren må kjøre `set-state --to trusted` separat etterpå. Det finnes alltid en vei tilbake uten gyldig sesjon: `ops/nas/enroll-device.sh` (billett, admin-DB) og `ops/nas/device-trust.sh set-state`.

**EIERHANDLING - ikke slå `enforce` PÅ i produksjon før trinn 1-6 er gjennomført og revisjonen er gjennomgått.** Ingenting her er utført mot NAS-en.

## 8. «Logg ut alle enheter» (revoke-all)

Eierens nødknapp for en enhet (eller alle) som ikke lenger er til å stole på. Én operasjon, per tenant i ÉN transaksjon, idempotent (en ny kjøring gir nuller). Kalleren MÅ være den konfigurerte eieren (`assertOwnerControlAuthorized`); mål-tenanten er alltid den betrodde `identity.tenant_id` (aldri et fritt parameter).

| Omfang | Hva |
|---|---|
| `person` | ÉN persons enheter i tenanten (personen kan være en annen enn eieren, så lenge den finnes i DENNE tenanten) |
| `person_all_orgs` | eierens EGEN person i ALLE organisasjoner der samme nøkkel er innrullert (oppdaget via nøkkelavtrykkene, levende og tilbakekalte); andre personer og tenants uten nøkkelen er uberørt |
| `tenant` | ALLE enheter i tenanten (alle personer); kan ikke kombineres med en person |

**Kategorier** (hver telles og revideres, aldri antatt > 0): (1) **nøkler**: `DeviceService.revokeDeviceKeyOn` (nøkkelen fjernes og avtrykket lagres; databasevakten setter `revoked` med årsak `revoke_all`, hvem og korrelasjon), enheter UTEN nøkkel røres ikke (`devices_keyless_skipped`); (2) **grants**: per enhet PLUSS en sveip over personens/tenantens gjenværende grants (ingen levende grant står igjen på en tilbakekalt enhet, uansett person-id); (3) **bekreftelser** (`action_confirmations`): ventende og godkjente, ubrukte settes til `expired` (ikke `rejected`, som ville blokkert en ny forespørsel); signerte godkjenninger er strukturelt døde fordi godkjennerens nøkkel er borte (`approverFor` gir ingen godkjenner); (4) **ubrukte innrullingsbilletter** settes som brukt FØRST, før enhetene låses (en samtidig BILLETT-innrulling er enten ferdig og tilbakekalles, eller feiler på billetten). **En samtidig `device_proof`-innrulling bruker ingen billett (fiks-runde 1, B-M1):** den fanges av at enhetene låses i TO omganger og tar unionen (`SELECT ... FOR UPDATE` i READ COMMITTED gir ett øyeblikksbilde fra setningens start, så en enhet som committer mens første omgang venter på en rads lås ville ellers overlevd; andre omgang tar et ferskt øyeblikksbilde og låser den). Senere innrullinger må vente på låsene nødknappen holder og feiler etterpå fordi den autoriserende nøkkelen er borte. Låsene tas i stigende `device_id` (felles låsrekkefølge, ingen vranglås mot en samtidig fjerning eller autorisasjon). **Restvindu (ærlig):** en enhet som committer ETTER andre omgang uten å ha trengt en låst rad (ingen kjent kodevei gjør det: `device_proof` krever den autoriserende radens lås, billetter er ugyldiggjort først) slipper unna akkurat denne kjøringen; grantene på den tilbakekalles likevel av den avsluttende sveipen, og en ny kjøring tilbakekaller enheten (operasjonen er idempotent og konvergerer; en kappløpstest i `wpmc4a-fix1-revoke-all` låser begge deler).
Resultatet har seks tellinger pr tenant og totalt: `devices_revoked`, `devices_already_revoked`, `devices_keyless_skipped`, `grants_revoked`, `confirmations_expired`, `enrollment_tickets_invalidated`, pluss `failed_tenants` (kun `person_all_orgs`; kjør på nytt) og `catalog_truncated` (B-L1: `true` når tenantkatalogen nådde taket på 1000: organisasjoner utenfor taket er verken tilbakekalt eller meldt i `failed_tenants`, så resultatet er ufullstendig; CLI-en skriver en advarsel og avslutter med kode 3, også for en dry-run, og eieren kjører `--scope person` mot hver aktuell tenant). `--scope tenant` mot en tenant som ikke finnes er en feil (kode 3, ingen revisjonsrad), aldri et «vellykket» kall med nuller. CLI-ens exit-koder: 0 = ok, 2 = bruksfeil/feil bekreftelse, 3 = avvist eller ufullstendig (feilede tenants, avkortet katalog).
**Verktøystien og nødveien (B-I2):** verktøyene `owner_controls.revoke_all_devices` og `executive.revoke_all_devices` går gjennom Tool Gateway, hvis scope-vakt kun tillater `person_id` = eierens EGEN person (`scope_mismatch:person_id`); å tilbakekalle en ANNEN persons enheter (en delegat) gjøres med `--scope person` i NAS-CLI-en, eller med `scope: tenant` (alle personer, inkludert eierens egen økt). Under en aktiv kill switch er verktøyene blokkert (som `revoke_device`): **NAS-CLI-en er den eneste nødveien** (admin-databasetilgang, ingen sesjon). Skjemaet har ingen push-/enhetstoken-kolonner å tilbakekalle (en strukturvakt låser det); sesjoner (samtalekontinuitet) lukkes ikke, som ved `revoke_device`.

**Fremgangsmåte på NAS-en** (eierhandling, IKKE utført):
1. **Dry-run FØRST** (uten `--confirm`: alt utføres og rulles tilbake, tallene er de faktiske, ingenting blir værende):
   `ops/nas/device-trust.sh revoke-all --tenant tenant-<slug> --scope person --person <person_id> --reason "begrunnelse"`
2. **Utfør** med typet bekreftelse (må være NØYAKTIG tenant-id-en):
   `ops/nas/device-trust.sh revoke-all --tenant tenant-<slug> --scope person --person <person_id> --reason "begrunnelse" --confirm tenant-<slug>`
   (`--scope person_all_orgs --person <din egen person_id>` for alle organisasjoner med samme nøkkel; `--scope tenant` uten `--person` for hele tenanten.)
3. **Kontroller:** `SELECT device_id, trust_state, trust_state_source, trust_reason_code, trust_changed_by FROM devices WHERE tenant_id = 'tenant-<slug>' ORDER BY device_id;`, `SELECT correlation, count(*) FROM device_trust_events WHERE reason_code = 'revoke_all' GROUP BY 1;` og `SELECT at, payload FROM audit_events WHERE type = 'owner_controls.devices_revoked_all' ORDER BY at DESC LIMIT 5;`.
4. **Rull enhetene inn på nytt** med en NY billett (`ops/nas/enroll-device.sh`): en tilbakekalt enhet kan aldri gjenopprettes.
Samme operasjon finnes som verktøy `owner_controls.revoke_all_devices` og `executive.revoke_all_devices` (klasse C `owner_override`, som `revoke_device`: step-up kreves, bokstavelig `confirm: "REVOKE_ALL_DEVICES"`, 5 pr minutt, ikke reverserbar; registrert kun når flagget er PÅ). Klasse C-dekningen er 111 med flagget PÅ (de to nye verktøyene; 109 uten), se `docs/runbooks/WPAUTH2A_CLASS_C.md`.
Andre kommandoer i samme skript: `status --tenant tenant-<slug> [--person <person_id>]` (les: enhetene, tillit, kilde, årsak, posture; aldri nøkler) og `set-state --tenant tenant-<slug> --device <id> --to limited|trusted [--confirm tenant-<slug>]` (eier nedgraderer eller gjenoppretter én enhet; en tilbakekalt enhet kan ikke gjenopprettes).

## 9. Rollback

Alt er **forover-only og expand-only**: migrasjon 163 legger til kolonner og to nye tabeller, ingen `DROP`, `RENAME`, `TRUNCATE` eller sletting av eksisterende data (en test låser det).

- **Umiddelbar tilbakerulling = flagget AV:** sett `JARVIS_MC_DEVICE_TRUST` til tomt/usatt (eller fjern linjen), `up -d api worker`. Ingen data endres og ingen migrasjon rulles tilbake; `trust_state` blir liggende i `devices`, men koden ignorerer den (ingen atferd). Verktøyene `revoke_all_devices` forsvinner (NAS-skriptet virker fortsatt).
  **ADVARSEL:** med flagget AV håndheves ikke `limited` lenger: en enhet du nedgraderte av sikkerhetshensyn fungerer da som før. Tilbakekall en kompromittert enhet (`revoke_device` eller `revoke-all`) FØR du ruller tilbake. En tilbakekalt enhet forblir tilbakekalt uansett flagg (databasevakten og nøkkelfjerningen er uavhengige av flagget).
- **«Flagg AV = main» gjelder koden og responsene, IKKE databasen (fiks-runde 1, A-L2):** vaktene og hendelsesskriveren fra migrasjon 163 gjelder uansett flagg. Hver tilbakekalling (`revokeDeviceKeyOn`, `revoke_device`, revoke-all) skriver derfor nå én rad i `device_trust_events` og én revisjonsrad (`device.trust_changed`) også med flagget AV, og en rå `UPDATE` av tillitskolonnene uten tillatelse avvises. Atferden mot klienter, SQL-setningene i utstedelse/`verify`/innrulling og responsformene er likevel main sine (låst av differensialtestene).
- **Ingen down-migrasjon:** kolonnene og tabellene blir stående uten effekt. En «contract»-fase (fjerne dem) er en egen, bevisst pakke.
- **Lås under migrasjonen:** CHECK-ene på `devices` tar en kort `ACCESS EXCLUSIVE`-lås mens tabellen skannes (`devices` er liten); bakfyllingen er to `UPDATE`-setninger som bare rører rader som fortsatt har kolonnestandardene. **Filen er ikke re-kjørbar på en levende database** (`ADD COLUMN` uten `IF NOT EXISTS`, og vakten avviser bakfyll-`UPDATE`-ene så snart en enhet har kilden `default`): migratoren (navnebasert, med sjekksum) kjører den nøyaktig én gang, og en feil midtveis rulles tilbake som helhet (ingen delvis tilstand). «Idempotent» gjelder dermed kun at migratoren aldri kjører den to ganger. Kjør `migrate` i et rolig øyeblikk. (En enhet med en svært lang `device_id` blokkerer ikke lenger migrasjonen: `wpmc4a-fix1-migration`.)
- **Sviktet oppstart:** `mc_device_trust_config_invalid_refusing_to_start` = ukjent verdi i `JARVIS_MC_DEVICE_TRUST`; `mc_device_trust_startup_failed_refusing_to_start` = 163 er ikke kjørt (`SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 5`). Kjør `migrate`, rett verdien, eller sett flagget AV.

## 10. Revisjon, personvern og MC-13a-kroker

Alle fem revisjonstyper har faste koder og felt: **aldri token, `grant_id`, nøkkel, nøkkelavtrykk, e-post eller fritekst**. Enheten står i `device_id`-kolonnen som i alle andre revisjonsrader (ikke i nyttelasten). Verdier som ikke er kjente koder blir `unknown` i nyttelasten, aldri en rå verdi.

| Type | Hvor | Innhold |
|---|---|---|
| `device.trust_changed` | databasevakten (migrasjon 163), uansett kodevei | decision `ALLOW`, reason = årsakskoden; payload `from`, `to`, `source`, `reason_code`, `correlation` (`from` = `to` = `limited` for en fornyet begrensning, A-M1); **aldri aktøren** (kun historikken `device_trust_events.actor_ref` har `person:<id>`/`system:<kilde>`) |
| `device.trust_would_deny` | observe: utstedelse, `verify` og `device_proof`-innrulling (best effort i et savepoint, B-L2) | decision `ALLOW` (observasjon, ikke avslag), reason = intern årsak; payload `mode`, `surface` (`issue`/`verify`/`switch`/`enroll`), `state`, `requested_strength`, `class`, `decision`, `reason` |
| `device.trust_denied` | enforce: utstedelse, `verify` og `device_proof`-innrulling (på den autoriserende enheten) | decision `DENY`, samme nyttelast |
| `device.posture_recorded` | `DevicePostureService` | `source`, `kinds`, validerte `app_version`/`os_version` (kort, validert versjonsstreng), `rejected`, `below_minimum`, `trust_changed` |
| `owner_controls.devices_revoked_all` | revoke-all, én rad pr berørt tenant | `scope`, `correlation` og de seks tellingene; reason = den rensede begrunnelsen (`clipRedacted`) |

**Personvern:** `device_posture_evidence` og `device_trust_events` er `ORG_OWNED` (tenant-eid, RLS `FORCE` med `WITH CHECK`) og står i `docs/security/PROCESSING_INVENTORY.md`. Evidensen har en sammensatt FK til `devices` med `ON DELETE CASCADE` og følger enheten (erasure-klasse `IDENTITY_SCAFFOLD`). Historikken er append-only og slettes IKKE av en kaskade (`APPEND_ONLY_EVIDENCE`, en oppføring i gjeldsregisteret; aktørreferansen `person:<id>` står i klartekst): en retensjons-/slettebeslutning er en eierbeslutning.
Rettigheter: runtime-rollen har kun `SELECT`/`INSERT` på historikken og `SELECT`/`INSERT` + `UPDATE(value, observed_at, expires_at)` på evidensen. Alle nye triggerfunksjoner har sitt eget `SET search_path = pg_catalog, public, pg_temp` (WP-SHADOW1).
**MC-13a (Security Event Plane) kobler hooks her senere - INGEN MC-13a-kode finnes i denne pakken:** (1) `device.trust_denied` (en nektet sesjon for en tilbakekalt/nedgradert enhet), (2) `device.trust_changed` med kilde `signal` (anomali/recovery), (3) `owner_controls.devices_revoked_all` (eierens nødknapp brukt), (4) gjentatte `device.trust_denied` fra samme enhet. Uavhengig varsling til eier (push) er MC-13a.

## 11. Mutanter

Kravet er minst 40 egne mutanter. **126 mutanter kjørt** (hver med byte-lik gjenoppretting; DB-mutantene som OS-bruker `postgres` mot embedded Postgres): **109 ble drept i første kjøring og 17 overlevde**. Analyse av de 17: **16 var testhull** (skjerpet, så kjørt på nytt: alle drept) og **1 er EKVIVALENT** (S01: tjenestens egen `revoked`-sjekk i `transitionOn` er redundant med den rene tilstandsmaskinen, som gir samme kode `revoked_is_terminal`, og med databasevakten og CHECK-en; ingen oppnåelig tilstand skiller dem). Sluttstatus: **125 drept, 1 ekvivalent, 0 overlevende uforklart.**

| Kategori | Antall | Hva |
|---|---|---|
| tilstandsmaskin (kanter, aktører, terminal, signal) | 16 | selvovergang, `revoked` terminal (ren funksjon og tjeneste), hver aktør (`posture_policy` kan ikke tilbakekalle, `signal` kan ikke gjenopprette, `revocation` kun til `revoked`, enheten selv aldri), `nonClientEvidence` som standard nei, årsak/kilde/tilstand-konsistens, signalomfang og telling av tilbakekalte/uendrede |
| `revoked` <=> `revoked_at`, databasevakter, CHECK-er, historikk, bakfyll | 16 | CHECK-en, terminalvakten, tillatelsesvariabelen, signal-gjenoppretting, eier uten hvem, ren metadata-endring, ulovlig kilde, kant, innsettingsvakt for historikk (tilstand og kjede), en ekstra ulovlig triple, evidens-CHECK-ene (verdi, kilde, utløp), rå INSERT av en tilbakekalt rad, bakfylt tidspunkt |
| tilstandstabellen (hver `limited`-rad) og styrke -> klasse | 14 | `limited` A, B, C, D, `revoked` A, `trusted` D, hver styrke, ukjent styrke, `allow_limited` kun for klasse A, ukjent tilstand/klasse |
| posture (utløp ±1 ms, kilder, regler, klient-evidens, rategrense) | 26 | `> now` vs `>= now` og `now + 1`, utløp NÅ ved innsamling, tidsavvik og klemming, tak på observasjoner, `min_source`, mislykket attestering, `missing`/`stale`, versjonssammenligning (kort versjon først), utledet innrullingsmåte, klient-evidens kan ikke gjenopprette, ingen posture for en tilbakekalt enhet, rategrense og vindusgrense |
| observe vs enforce, flagg AV og oppstart | 12 | byttet observe/enforce, `verify` som aldri nekter, ukjent modus, uleselige fakta, AV leser trust-SQL, AV leser databasen ved oppstart, flagget kontrolleres ikke (api og worker), PÅ gir ikke gate/verktøy, trim/små bokstaver, tom streng |
| revisjonskoder og PII | 14 | feil revisjonstype, rå verdier i nyttelasten, aktør i revisjonsnyttelasten, `decision` for observe, flate (`switch`/`verify`), dedupe (av og grense), klientsikker årsak, org-switch-nyttelast, revisjonstypen for revoke-all |
| revoke-all per kategori og verktøy | 19 | nøkler, grants per enhet og sveip, godkjente/forbrukte/via-enhet-bekreftelser, billetter (utløpt, andre personer), dry-run, eier-autoritet, omfang, keyless, idempotens, historikkårsak og aktør, step-up, rategrense, bekreftelsesliteral og klasse for verktøyet |
| tenant-/person-isolasjon og rettigheter | 9 | RLS-policy åpen (evidens og historikk), signal på person rammer alle, posture for en annen persons enhet, `person_all_orgs` for en annen person, same-key-sjekk, feil RLS-kontekst, identitets-tenant to ganger, UPDATE-rettighet på historikken og på hele evidensraden |

Radene summerer til 126 (hver mutant er telt én gang under hovedkategorien sin). Hver mutant er én eksakt tekstendring i én fil, kjørt mot de relevante testfilene av en driver utenfor repoet; hele listen (id, fil, endring, testfil, utfall) ble gitt til reviewer sammen med sluttrapporten. Testene som ble skjerpet etter første kjøring: `wpmc4a-device-trust` (korte versjoner først), `wpmc4a-migration` (vaktmelding pr avvisning), `wpmc4a-trust-service` (ukjent modus), `wpmc4a-posture-service` (vindusgrense, ±1 ms, tak, bevis for NETTOPP den utløsende typen), `wpmc4a-enforcement` (gaten alene: uleselige fakta, nyttelast, dedupe) og `wpmc4a-revoke-all` (ingen levende grant på en tilbakekalt enhet, forbrukte bekreftelser røres aldri).

**Fiks-runde 1: 78 egne mutanter mot de nye kodeveiene** (samme driver og regler: én eksakt tekstendring i én fil om gangen, byte-lik gjenoppretting, DB-mutantene som OS-bruker `postgres` mot embedded Postgres; «drept» = minst én test feiler). Gruppene (hver mutant er talt én gang), uten tabellrader fordi tabellen over er byggerens og summeres av `wpmc4a-runbook`:
- databasevaktene i 163 (lengdegrenser, kanten `limited>limited`, gjenopprettingsvakten, `trust_changed_at`, `revoked`-grenen, kjedevakten, tid i historikken, FK mot tenants): 17
- contracts (id-grammatikken, `trustRestatementAllowed`, listen over posture-årsaker, signalskjemaet): 6
- `DeviceTrustService` (fornyet begrensning, `posture_cannot_restore`, tellingen av `restated`, ingen lengdegrense i tjenesten): 8
- posture (monoton `observed_at`: `<`, `>=` og ingen vakt; `applied`/`rejected`; ingen lengdegrense): 6
- innrulling, gate og `verify` (trust-sjekken i `device_proof`-innrullingen i alle tre moduser, styrke, avslagskode og -nyttelast, observe via savepoint, dedupe-nøkkelen, `decision`): 11
- revoke-all (to låseomganger, `FOR UPDATE`, låsrekkefølge, `catalog_truncated`, tenant-eksistens, `failed_tenants`, person kjent via enhet, begge grant-sveipene): 12
- CLI (exit 3 for plan og utførelse, `catalog_truncated`, redigert feilmelding, ukjent tenant, melding for fornyet begrensning, id-grammatikk): 8
- `switch_ref` (a-f-kravet, enslig `a`, forsøksgrensen, reserveformen): 4
- låsrekkefølgen i `handle` (`ORDER BY` for person og tenant): 2
- reviewernes overlevende gjenkjørt mot den rettede koden og oppstartskoblingen (`deviceTrustMode`, etiketten i `trustCheck`, tenant-låsen uten `FOR UPDATE`, `...deviceTrust.grants` i `main.ts`): 4

Utfall: **75 ble drept i første kjøring og 3 overlevde.** Analyse: R11 (tenant-sveipen i revoke-all slått av) og S02 (`switch_ref` forkaster en enslig `a`) var TESTHULL: en deterministisk kappløpstest (en enhet med et levende grant som committer etter begge låseomgangene, før sveipen) og telling av trekninger ble lagt til, og begge ble drept ved ny kjøring. X02 er EKVIVALENT: etiketten på reservegrenen i `trustCheck` brukes kun når evalueringens årsak er `null`, som den bare er for tillatte vurderinger, der `reason` er meningsløs og ingen forbruker leser den. **Sluttstatus for fiks-runde 1: 77 drept, 1 ekvivalent, 0 overlevende uforklart.**
Reviewernes overlevende (A: SQL03, SQL06, SQL07, SQL19, SQL20, SQL37, TS04, TS05; B: E08, E10, R04, R05, R07, R15, R23, C11, W07) er permanente, veinavnede tester (`wpmc4a-fix1-db-guards`, `wpmc4a-fix1-lock-order`, `wpmc4a-fix1-observe`, `wpmc4a-fix1-revoke-all`, `wpmc4a-fix1-cli`, `wpmc4a-startup-wiring`) og er gjenkjørt som mutanter mot den rettede koden: alle drept (reviewer B sin E11 er den samme ekvivalente etiketten som X02).

## 12. Kjente begrensninger, DEFERRED/PARTIAL og NOT VERIFIED

**NOT VERIFIED (alt mot virkeligheten):** INGENTING er kjørt mot NAS-en, en ekte enhet, en ekte nettleser/app, plattformattestering eller en MDM. Alt over er bevist kun mot embedded Postgres og enhetstester. Utrullingen i §7 og revoke-all i §8 er eierhandlinger som ikke er utført. Ytelsen av `verify` med trust-SQL (ett oppslag med en delspørring mot evidensen) er ikke målt under last.

- **PARTIAL: klasse D-godkjenninger (`approverFor`).** En `limited` (eller posture-svak) enhet kan fortsatt signere et klasse D-godkjenningsobjekt: `approverFor` er bevisst uendret (ingen endring i approval-/policykode i denne pakken). Authority-konsumpsjon av tilstandstabellen er MC-7. **`approverFor` har TO konsumenter (B-I3):** klasse D-godkjenninger (`modules/policy/src/approval-verifier.ts`) og signert bildeopplasting (`modules/vision/src/capture.ts`); begge er PARTIAL av samme grunn, og revoke-all dreper dem begge strukturelt (godkjennerens nøkkel er borte, `unknown_device`). `wpmc4a-fix1-surfaces` feller testen hvis en tredje konsument tilkommer uten å bli klassifisert.
- **PARTIAL: `limited` og signaler gjelder én (tenant, enhetsrad), ikke nøkkelen (A-L3/B-I4).** Samme nøkkel er en egen enhetsrad i hver organisasjon og forblir `trusted` i de andre organisasjonene når én rad nedgraderes (eier-`set-state` eller et signal). Tilbakekalling har `person_all_orgs`; nedgradering har det IKKE. Begrunnelse: signalporten og tjenestene kjører som runtime-rollen under RLS og kan per konstruksjon ikke lese andre tenanter (det eneste kryss-tenant-sporet er eierens admin-CLI med katalog og nøkkelavtrykk, som `revoke-all`), og `limited` er en mykere inneslutning enn `revoked`: nødveien for en kompromittert nøkkel er `revoke-all --scope person_all_orgs`, som tilbakekaller overalt. Signalprodusenter (MC-4b/MC-13a) må selv sende ett signal pr berørt tenant; for en manuell nedgradering kjører eieren `set-state` pr organisasjon. Et kryss-organisasjon-omfang for nedgradering er en egen, bevisst leveranse sammen med produsentene.
- **PARTIAL: ingen api-rute for posture.** `DevicePostureService` er en intern tjeneste (`recordClientReport`, `recordObserved`, `refreshFromSource`); ingen rute tar imot en klient-rapport ennå (en rute som tar imot klient-oppgitt posture er en egen, trygt avgrenset leveranse). Mottakere (MC-4b, MC-13a, en MDM-adapter) får den fra oppstarten (`posture` i `DeviceTrustRuntime`).
- **DEFERRED: konfigurasjonskilde for minimumsversjoner** (§4): ingen versjonsbasert nedgradering i drift før en kilde finnes.
- **DEFERRED: plattformattestering og MDM (EXTERNAL).** Porten `DevicePostureSource` og testene mot en falsk kilde finnes; ingen leverandør-SDK. Typen `attestation` kan kun komme fra en attestert kilde.
- **DEFERRED: nøkkelrotasjon rører ikke evidensen.** Posture-evidens følger enheten, ikke nøkkelen: etter en rotasjon består evidensen til den utløper. Bør klareres når ekte attestering kommer.
- **DEFERRED: distinct-device-godkjenning og recovery (MC-4b)**: signalet `recovery_started` har en port og en regel, men ingen produsent er koblet til. Det samme gjelder anomalisignalene (MC-13a).
- **DEFERRED: eier-varsel (push) ved nedgradering/tilbakekalling** (MC-13a).
- **PARTIAL: kontrollsenteret.** Verktøyet `executive.revoke_all_devices` er tillatt som kontrollhandling, men kontrollsenterets sikkerhetsliste er ikke utvidet med den.
- **DEFERRED: klassifisering av de nye håndhevingsfilene i konstitusjonen (EV0).** Filene er ikke klassifisert i EV0-konstitusjonen (en egen, bevisst endring; ingenting her endrer konstitusjonen).
- **Enforce-standard og eldre enheter:** standardpolicyen låser `signed` sesjoner for enheter uten verifisert innrullingsmåte (§4, §7 steg 2): kjør observe og gjennomgå enhetstypene FØRST.
- **Bakfyll:** eksisterende, ikke-tilbakekalte enheter blir `trusted` (samme tillit som i dag). Å la uverifiserte enheter starte som `limited` er en eierbeslutning (Q-forslag i sluttrapporten).
- **Sesjoner lukkes ikke** av revoke-all (samtalekontinuitet er ikke autoritet): grants er beviset og dør.
- **PARTIAL: `person_all_orgs` oppdager organisasjonene via tenantkatalogen (maks 1000 tenants) og samme nøkkelavtrykk.** En organisasjon der samme nøkkel ikke er innrullert berøres ikke; en organisasjon utenfor katalogtaket berøres heller ikke, men er nå SYNLIG: resultatet har `catalog_truncated: true` (B-L1; CLI: advarsel og exit 3); en tenant der transaksjonen feilet står i `failed_tenants` (kjør på nytt: operasjonen er idempotent). Et katalogoppslag som feiler etter at identitets-tenanten er gjort gir en feil til kalleren (første tenant er ferdig; kjør på nytt).
- **Rategrensen for klient-rapporter er i minnet** (pr prosess): flere api-instanser har hver sin teller.

## 13. Referanser

- Migrasjon og vakter: `modules/core/src/db/migrations/163_device_trust.sql`; skjemaklassifisering `docs/runbooks/WPMC8A_SCHEMA_CLASSIFICATION.md`; triggerfunksjoner `docs/runbooks/WPSHADOW1_TRIGGER_SEARCH_PATH.md`.
- Enhetstyper og kanalbinding (verifisert innrullingsmåte): `docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md`.
- Organisasjoner og org-sesjoner (switch, `reauthorization_required`): `docs/runbooks/WPMC2_ORG_SCHEMA.md`, `docs/runbooks/WPMC3_ORG_SESSIONS.md`.
- Klasse C-dekning for de to nye verktøyene: `docs/runbooks/WPAUTH2A_CLASS_C.md`.
- Behandlingsregister og erasure: `docs/security/PROCESSING_INVENTORY.md`, `modules/core/test/fixtures/secret-sink-baseline.json` (K7e: nye (fil, tabell)-skrivinger er klassifisert).
- Koden: `packages/contracts/src/device-trust.ts`, `modules/core/src/services/{device-trust-gate,device-trust-service,device-posture-service}.ts`, `modules/owner-controls/src/revoke-all.ts`, `apps/api/src/device-trust-wiring.ts`, `ops/nas/device-trust.sh`.
- Testene: `wpmc4a-device-trust`, `wpmc4a-migration`, `wpmc4a-trust-service`, `wpmc4a-posture-service`, `wpmc4a-enforcement`, `wpmc4a-off-differential`, `wpmc4a-revoke-all`, `wpmc4a-revoke-all-tool`, `wpmc4a-revoke-all-structure`, `wpmc4a-startup-wiring`, `wpmc4a-device-trust-cli`, `wpmc4a-runbook`.
- Testene fra fiks-runde 1: `wpmc4a-fix1-grammar-drift`, `wpmc4a-fix1-trust-causes`, `wpmc4a-fix1-posture-order`, `wpmc4a-fix1-db-guards`, `wpmc4a-fix1-lock-order`, `wpmc4a-fix1-migration`, `wpmc4a-fix1-enroll-trust`, `wpmc4a-fix1-observe`, `wpmc4a-fix1-surfaces`, `wpmc4a-fix1-switch-ref`, `wpmc4a-fix1-long-id`, `wpmc4a-fix1-revoke-all`, `wpmc4a-fix1-revoke-all-catalog`, `wpmc4a-fix1-cli`, `wpmc4a-fix1-runbook`.
