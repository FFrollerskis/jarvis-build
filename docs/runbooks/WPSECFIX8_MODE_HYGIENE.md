# WP-SECFIX8: modus-hygiene (en skrivefeil i en vernebryter stopper oppstarten)

**Status (2026-12-24): BYGGET OG TESTET LOKALT (embedded Postgres). IKKE KJØRT MOT NAS-en. INGENTING ER `VERIFIED`.**
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør, pakke eller migrasjon.

## 1. Regelen

Gyldige verdier virker som før. En **ugyldig** verdi stopper oppstarten før noe annet skjer, aldri stille «av».
Tom eller usatt er bryterens egen standard. Meldingen har variabelnavnet og de gyldige verdiene, aldri verdien du skrev.

| Hvor | Hva du ser ved ugyldig verdi |
|---|---|
| `api`, `worker` | prosessen avslutter med feil; loggen inneholder `guard_switch_invalid` (boolske), bryterens egen kode eller `guard_mode_invalid` (§3) |
| `migrate` | `guard_switch_invalid_refusing_to_start` eller `guard_mode_invalid_refusing_to_start` (exit 1), før database og migreringer |
| `org-admin`, `provision-business-tenant` | `guard_switch_invalid_refusing_to_start` (exit 2), før database |
| plattform-CLI (`ops/nas/platform-secrets.sh`) | DORMANT (exit 5), ingenting gjøres |

## 2. Boolske vernebrytere

Kun nøyaktig disse stavemåtene (ingen store bokstaver, ingen blanke):

| Bryter | Gyldige verdier | Standard (tom/usatt) | Stopper ved annen verdi |
|---|---|---|---|
| `JARVIS_MC_MEMBERSHIP_V2` | `true`, `false` | av | api, worker, migrate, org-admin, provision-business-tenant |
| `JARVIS_MC_ORG_SESSIONS` | `true`, `false` | av | api, worker |
| `JARVIS_PLATFORM_VAULT` | `on`, `off` | av | api, worker, migrate (plattform-CLI: DORMANT) |
| `JARVIS_LOCAL_MODEL_URL_GUARD` | `on`, `off` | av | api, worker |
| `JARVIS_RESTRICTED_CONTEXT_GUARD` | `on`, `off` | av | api, worker |
| `JARVIS_MEMORY_AUTO_APPROVE` | `true`, `false` | **PÅ** | api, worker |
| `JARVIS_MIGRATE_PLAN_ONLY` | `true`, `false` | av | migrate (så `True` aldri kjører den ekte migreringen) |
| `JARVIS_PERSONAL_HOME_CRITICAL` (herdede lås/alarm-verktøy) | `on`, `off` | av | api, worker (compose gir den kun til api) |

`JARVIS_PERSONAL_HOME_CRITICAL=on` virker kun sammen med `JARVIS_STEPUP_CHANNEL_BINDING=enforce`; uten den har den ingen
effekt og vises `off` i oversikten (`WPG2_PERSONAL.md`).

## 3. Flerverdige modus-flagg

| Bryter | Gyldige verdier | Standard | Ved ukjent verdi |
|---|---|---|---|
| `JARVIS_CLASS_C_PIPELINE` | `off`, `observe`, `enforce` (store/små og blanke tillatt) | `off` | **nytt:** api og worker stopper (`jarvis_class_c_pipeline_invalid`) |
| `JARVIS_TOOL_REQUEST_DIGEST` | `off`, `observe`, `enforce` (store/små, blanke) | `off` | stopper (uendret) |
| `JARVIS_TOOL_LEDGER_RECONCILE` | `off`, `on` (store/små, blanke) | `off` | api stopper (uendret); **nytt:** worker stopper også |
| `JARVIS_MC_COMPANY_LOCK`, `_DEVICE_TRUST`, `_AUTHORITY_V2`, `_VAULT_V2`, `_CONNECTIONS` | `off`, `observe`, `enforce` (eksakt) | `off` | stopper (uendret) |
| `JARVIS_MC_RECOVERY` | `off`, `on` (eksakt) | `off` | stopper (uendret) |
| `JARVIS_MC_SECEVENTS` (kun api) | `true`, `false` (eksakt) | av | stopper (uendret) |

**Nytt:** en ukjent verdi stopper også der ingen egen leser kjører: api uten database (helse-modus) og worker (ledger-
avstemmingen) med `guard_mode_invalid: <navn>`, og `migrate` (`JARVIS_MC_VAULT_V2`/`_CONNECTIONS`) før database og
migreringer. Kjent begrensning (`PARTIAL`): i helse-modus meldes en ugyldig verdi i en av budsjettvariablene
(`JARVIS_CLAUDE_BUDGET_*`) under radnavnet `JARVIS_CLAUDE_BUDGET_HARD_STOP`.

## 4. Brytere som bevisst IKKE stopper oppstarten

- `JARVIS_STEPUP_CHANNEL_BINDING`: ukjent verdi gir `observe` og meldes som `invalid_value` i `/infra/status` (D-499:
  en skrivefeil slår aldri noe på). Flagg som venter på bindingen forblir av.
- `JARVIS_TOOL_CALL_ABORT` og `JARVIS_COMMS_QUIET_HOURS`: vernet er PÅ som standard og kun `off` slår det av, så en
  skrivefeil beholder vernet.
- Lempelser av et vern (`JARVIS_GITHUB_APP_ALLOW_PAT_FALLBACK`, `JARVIS_GITHUB_ALLOW_OTHER_REPOS`,
  `JARVIS_LOCAL_MODEL_ALLOW_TAILSCALE`, `JARVIS_VISION_ALLOW_TAILSCALE`, `JARVIS_VOICE_ALLOW_TEST_ADAPTERS`,
  `JARVIS_BUDGET_APPROVED`, `JARVIS_EV_PREAPPROVED_FAILOVER`): kun den avtalte sannverdien (`on`/`true`) lemper, så en
  skrivefeil gir strengere oppførsel. Lempelsene vises i oversikten (§5; unntatt voice-adapteren).
- `JARVIS_MEMORY_RESENSITIZE`: ukjent verdi = `report` (standard). Minnetekst klassifiseres uansett ved bruk (D-451).
- `JARVIS_POLICY_AUDIT_SINK`: kun journal, ingen håndheving (ukjent verdi meldes i loggen).
- Funksjonsflagg (kontrollsentre, OIDC, vision, personlig/situasjon/kommunikasjon m.fl.): ukjent verdi = funksjonen er AV.
  Unntak: `JARVIS_PERSONAL_HOME_CRITICAL` (§2).

## 5. Se hva som faktisk gjelder

- Oppstartslinjen, én per prosess:
  `{"msg":"guard_switch_modes","process":"api"|"worker"|"migrate","modes":{"<bryter>":"<effektiv modus>"}}`.
- `GET /infra/status` har feltet `guard_switches` (kun eier) med samme innhold for api-prosessen. Kun navn og modus
  (`on`, `off`, `observe`, `enforce`, `db`, `inactive`, `production`, `not_production`), aldri verdier.
  En rad som leses `invalid` stopper prosessen (api også uten database, worker og migrate), så den ses bare i
  oppstartslinjen til en prosess som avslutter.

## 6. Eierens steg på NAS (NOT VERIFIED)

1. **Før oppgradering:** sjekk `.env`. En stavemåte som før ble ignorert stopper nå oppstarten (f.eks. `=off` på en
   `true`-bryter, `=true` på en `on`-bryter, `ON`, `True`):
   `grep -E '^JARVIS_(MC_MEMBERSHIP_V2|MC_ORG_SESSIONS|PLATFORM_VAULT|LOCAL_MODEL_URL_GUARD|RESTRICTED_CONTEXT_GUARD|MEMORY_AUTO_APPROVE|MIGRATE_PLAN_ONLY|CLASS_C_PIPELINE|PERSONAL_HOME_CRITICAL)=' .env`
2. Sett `JARVIS_ENV=prod` (se §8).
3. `docker compose --env-file .env -f infra/local/docker-compose.yml up -d --build`, les `guard_switch_modes` i
   loggen til api, worker og migrate, og se `guard_switches` i `/infra/status`.

## 7. Finanslåsen i worker (H4)

Med `JARVIS_RESTRICTED_CONTEXT_GUARD=on` får også worker finanslåsen mot sky- og ukjent modell (før: kun api). Worker
logger `{"msg":"restricted_context_guard","enabled":true}`. Start **api og worker** på nytt etter endring.
Se `WPN1_RESTRICTED_HISTORY.md`.

## 8. Demo-data ved `JARVIS_ENV=dev` (H5)

`dev` (standard, også i compose) seeder demo-data, bl.a. enheten `dev-web`. Den har ingen nøkkel: den kan ikke brukes,
kan ikke gå god for andre enheter og kan ikke innrulleres uten eierbillett (testet). Sett `JARVIS_ENV=prod` på NAS
(`production` regnes også som produksjon av seedingen, men avvises av vault v2 og tilkoblinger). En allerede seedet
`dev-web`-rad blir liggende; den er ufarlig uten nøkkel. Standardverdien er bevisst ikke endret.

## 9. Per-IP-grensen bak en videresending (H7): målt lokalt, NOT VERIFIED på NAS

api-et bruker TCP-peeren som klientadresse og stoler på `X-Forwarded-For` kun når peeren er 127.0.0.1 eller ::1
(`apps/api/src/http-guard.ts`, `clientKey`). Testen `apps/api/test/wpsecfix8-ratelimit-peer.test.ts` viser:

- videresending fra en ikke-loopback adresse: **alle klienter deler ett tak**, og `X-Forwarded-For` ignoreres;
- proxy på loopback med `X-Forwarded-For`, eller direkte klienter: hvert sitt tak.

Med `tailscale serve --bg http://127.0.0.1:3010` mot en publisert Docker-port er det sannsynlig (**antakelse**, ikke
målt på NAS) at containeren ser Docker-broens gateway som peer. Da deler alle klienter taket (30/min per
autentiseringsrute og 600/min totalt). Det feiler lukket (ingen omgåelse), men én klient kan stenge andre ute.
Grensen per enhet (120/min) påvirkes ikke.

**Mål på NAS (NOT VERIFIED)** mens en klient på et annet nett kaller api-et (gjenta kallet; en kort forespørsel
forsvinner raskt): `docker compose --env-file .env -f infra/local/docker-compose.yml exec api netstat -tn` og se
peer-adressen («Foreign Address»). api-imaget er `node:22-alpine`: `ss` finnes ikke, `netstat` kommer fra BusyBox.
**Hva eieren må sette:** ingenting finnes å sette i dag; ingen miljøvariabel styrer hvem som er betrodd proxy.
Bekrefter målingen en felles bøtte, trengs en kodeendring (en liste over betrodde proxyer) eller en proxy i api-ets
eget nettnavnerom (ikke testet).
