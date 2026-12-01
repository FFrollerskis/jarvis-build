# WP-MCE0: Empire-kjernen (tier-gulv, EmpireGrant, epoker, replay-vern, aggregat-cache-regler, tripwires)

**Status (2026-12-01): BYGGET OG TESTET I SANDKASSEN SOM REN, DORMANT PAKKE (`modules/empire`, ingen DB, ingen runtime-kobling) - IKKE KJØRT MOT NAS-en, IKKE DEPLOYET, INGENTING ER `VERIFIED`.**
Beslutninger føres av lead (denne grenen rører ikke `DECISIONS_AND_ASSUMPTIONS.md`, `OPEN_QUESTIONS.md`, `FINDINGS_LEDGER.md`, `PROJECT_STATUS.md`, `CLOSURE_MATRIX_HF1_HF2.md` eller `OWNER_ACTIONS_HF1_HF2.md`); forslag står i §10.
Branch `claude/wp-mce0-empire-core`, base `origin/main` (flettet inn to ganger, to-forelder). `CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen leverandør, ingen SDK, ingen ny avhengighet utover `zod` og `@jarvis/contracts`.
Migrasjon: **ingen**. Miljøvariabler/flagg: **ingen**. Endringer utenfor pakken: én alias-linje i `vitest.config.ts` og én importer-blokk i `pnpm-lock.yaml`.
Org = tenant (lead-beslutning D-497): Empire er KUN et grant og en cache OVER organisasjoner/sesjoner. Pakken eier ingen identitet, ingen ACL, ingen credentials, ingen selskapsdata og ingen varig kryssselskapsminne.

## 1. Oversikt: krav, status, kode, test

Statusord: `BUILT_UNWIRED` = ferdig og testet, men ikke koblet til noe (ingen importør). Alt er i tillegg `DORMANT` og `NOT VERIFIED` på NAS.

| Krav (rad-ID i kravkartet) | Status | Kode | Test |
|---|---|---|---|
| K1 tier-gulvalgebra (E03) | `BUILT_UNWIRED` | `modules/empire/src/tiers.ts` (`computeEffectiveTier`, `TIER_FLOOR_TABLE`, `tierPolicyDigest`) | `test/tiers.test.ts` (61) |
| K2 endringsregler (T01, E04) | `BUILT_UNWIRED` | `src/tier-change.ts` (`evaluateTierChange`) | `test/tier-change.test.ts` (12) |
| K3 EmpireGrant-kontrakt (E08) | `BUILT_UNWIRED` | `src/grant.ts`, `src/identifiers.ts`, `src/instant.ts` | `test/grant-contract.test.ts` (35) |
| K4 verifikasjon, TTL, PoP, replay (E08-E11) | `BUILT_UNWIRED` | `src/verify-grant.ts` (`verifyEmpireGrant`, `revalidateNavigationProof`), `src/replay-guard.ts`, `src/ports.ts` | `verify-grant.test.ts` (80), `verify-hardening.test.ts` (17), `revalidate.test.ts` (20), `replay-guard.test.ts` (12) |
| K5 epoketeller og bump-API (E09) | `BUILT_UNWIRED` | `src/epochs.ts` (tabell, hendelser, porten), `src/epoch-book.ts` (`EpochBook`) | `test/epochs.test.ts` (40) |
| K6 aggregat-cache-regler (E16, E17, N06, T07) | `BUILT_UNWIRED` | `src/metrics.ts`, `src/aggregate-cache.ts` | `metrics.test.ts` (53), `aggregate-cache.test.ts` (64), `aggregate-invalidation.test.ts` (33) |
| K7 tripwires (E17, E18, N01, N02, N06, N07) | `BUILT` (vakter i CI-kjøringen) | `test/support/repo-scan.ts` | `tripwires.test.ts` (42), `policy-boundary.test.ts` (17) |
| K8 tier x grant (samspill) | `BUILT_UNWIRED` | `src/verify-grant.ts` (`checkAuthoritativeState`) | matrise i `verify-grant.test.ts` (K8-blokken) og `revalidate.test.ts` |

Totalt 486 tester i 13 filer (alle bestått i sandkassen 2026-12-01). Kommando (ingen DB): `pnpm exec vitest run --maxWorkers=2 modules/empire/test`.

## 2. Hva som er bygget (og hva som IKKE er det)

- **Tier-gulv.** Effektiv tier T1-T4 = MAKS av gulv fra ressurser, dataklasser, authority-nivå (klasse A-D) og regulatoriske flagg. Gulvene er en dypfrosset TABELL (data, ikke if-kjeder), total over alle signaler og festet med et sammendrag (`tierPolicyDigest`): endring av taksonomi/kriterier feiler en festet test til noen endrer den bevisst (klasse D + revisjon). Brukeren kan BE om en tier (`requested_tier`), men forespørselen er aldri en inngang til utregningen. `evaluateTierChange` returnerer en BESLUTNING som data (aldri sideeffekt): enhver endring krever klasse D, nedgradering kan aldri gå under gulvet (ikke engang med klasse D), og reklassifisering OPP ved kapabilitetsøkning er automatisk og obligatorisk.
- **EmpireGrant.** Egen `.strict()`-kontrakt (IKKE `IdentityContext`, som er `.strict()` og brukt i hundrevis av filer): `jti`, bruker/sesjon/enhetsnøkkel, `empire_id`, sortert entitetssett med roller, `tier`, FIRE epoker, `auth_strength`, utstedt/utløp og `entity_set_hash` (domeneseparert SHA-256 over kanonisk JSON av det sorterte settet). Signeringsbytes er domeneseparerte (`jarvis.empire.grant.v1` og `jarvis.empire.pop.v1`) og binder alle felt.
- **Verifikasjon.** `verifyEmpireGrant(grant, ctx)` kaster aldri og returnerer et NAVIGASJONSBEVIS (`NavigationProof`): et frosset, tidsbegrenset, punktvis faktum som oppgir hva det IKKE dekker (verktøy-/DB-autorisasjon, klasse D, restricted finans, høyere tier, andre empire). Beviset er ikke en `IdentityContext` og har ingen av feltene Policy Gateway leser; kun verdier laget av verifikasjonen godtas av `isVerifiedNavigationProof` (identitet, ikke form). `revalidateNavigationProof` avgjør et allerede verifisert bevis mot GJELDENDE tilstand på nytt uten å forbruke `jti` (en tier-bump eller et tilbakekall gjør det ugyldig umiddelbart).
- **Epoker.** Hver epoke er en SUM av monotone tellere for nøyaktig scopet (membership: bruker x entitet; policy: global + Company Lock per entitet; tier: per entitet; empire: sammensetning + entitetens livssyklus + fjerning fra denne empire). `GRANT_INVALIDATION_TABLE` (tolv hendelsestyper) sier hva hver hendelse gjør; `invalidatesGrant(event)` slår opp raden; `EpochBook` er en atomisk, prosess-lokal implementasjon bak `EpochSource`-porten med eksport/import av tilstand for MCE2.
- **Replay-vern.** `ReplayGuard`-port og `ProcessLocalReplayGuard`: atomisk sjekk-og-sett, utløpsrydding, begrenset størrelse (en full tabell kaster og kaster ALDRI ut en levende jti), fail-closed.
- **Aggregat-cache.** Nøkkel = `empire_id` + `entity_set_hash` + metrikk (id + versjon). Kun NORMALISERTE KPI-er: registrerte metrikker og typede skalarverdier (antall, beløp i minste enhet med valuta, varighet, forhold 0-1, status fra en lukket etikettliste), aldri fritekst, rader eller identifikatorer. Ett bidrag per kildeentitet (verdi, kildeversjon, `as_of`). Kort TTL (standard 60 s, tak 5 min). Skriving og lesing krever et revalidert navigasjonsbevis; lesing beviser tilgang til HVER bidragende entitet NÅ via `EntityAccessSource`: mangler beviset for én entitet er bidraget FRAVÆRENDE (ikke maskert), sammenslåingen regnes uten det, og visningen merkes `partial`. Ugyldiggjøring både PUSH (`invalidate(hendelse)`, `CACHE_INVALIDATION_TABLE`) og PULL (epokestempel på oppføringen).
- **Tripwires.** Se §6.

**Bygges IKKE her** (bevisst, jf. byggeordren): DB/migrasjoner (tabellene kommer i MCE1/MCE2/MCE3), ruter/server-/sesjonskobling (MCE2), UI, nøkkelhåndtering, nye flagg, endringer i `apps/*`, `packages/contracts`, `modules/policy`, `modules/tool-gateway` eller `modules/core`.

## 3. Garantier og rekkefølge i verifikasjonen

Rekkefølgen er fastlagt og testet (en avvisning brenner aldri `jti`; ingen kildeoppslag før signatur OG besittelse er verifisert):
1. kontekst (ugyldig = `invalid_context`), 2. grantets form (`.strict()`, størrelsesgrense på entitetslisten FØR skjemaet; ugyldig = `malformed_grant`), 3. utsteders signatur via `GrantVerifier` (ugyldig = `invalid_signature` + hendelse uten tilskrivning), 4. kanonisk sett og `entity_set_hash` (avvik = `grant_integrity_violation`), 5. levetid (maks 5 min UANSETT hva utsteder sier; utløpet har ingen toleranse; klokkeskjev kun for «utstedt i fremtiden», standard 5 s, tak 30 s), 6. autentiseringsstyrke (minst `active`; konteksten kan bare stramme inn) og T4 (aldri grantbar), 7. binding til sesjon og enhet (`grant_theft_suspected`), 8. besittelsesbevis (Ed25519 fra enhetsnøkkelen over jti, enhet, sesjon, sett-hash og presentasjonstid; vindu +-30 s), 9. epoker og tilbakekall (enhet, sesjon, risiko, deretter «epoke foran» som integritetsbrudd, deretter stale i rekkefølgen medlemskap, policy, tier, empire), 10. levende entitetstilstand og same-tier-regelen (hver entitets effektive tier = MAKS av K1-gulv og lagret tier må være NØYAKTIG grantets), 11. `jti` forbrukes SIST.

Same-tier-regelen: grantets tier == effektiv tier for HVER entitet. Høyere entitet = `tier_exceeds_grant`, lavere = `tier_mismatch`. T4 er aldri dekket av et sømløst grant.

**Navigasjonsbeviset er aldri en verktøy-/DB-autorisasjon alene.** Hver sensitiv handling avgjøres av gjeldende autoritativ tilstand og Policy Gateway; restricted finans og klasse D krever step-up også mellom same-tier-selskaper (`restricted_finance_entity_ids` i beviset peker ut entitetene).

## 4. Porter MCE2/MCE3 må implementere (kontrakt)

| Port | Metoder | Krav |
|---|---|---|
| `GrantVerifier` | `verifyGrantSignature`, `verifyPossession` | Ed25519; MÅ svare nøyaktig `true` (alt annet = avvist); kast/avvist løfte = `verifier_unavailable`. Pakken har INGEN nøkkelhåndtering: MCE2 kobler eksisterende enhets-/sesjonsnøkler og utsteders nøkkel. |
| `EpochSource` | `read(scope)` | Monotone tellere, atomiske bump, summer per scope som `EpochBook`; varig. Ugyldig svar = `epoch_source_invalid`, kast = `epoch_source_unavailable`. |
| `EntityStateSource` | `statesOf(ids)` | Svarer med et `Map`; levende livssyklus og DAGENS inventar (K1-signaler) og eventuelt lagret tier. |
| `ReplayGuard` | `consume(entry, now_ms)` | ATOMISK sjekk-og-sett som er DELT mellom alle prosesser (i DB: unik `jti`), begrenset, fail-closed. `ProcessLocalReplayGuard` gjelder kun én prosess. |
| `AggregateCacheStore` | `get`, `put`, `purge` | Kun nøkkeloppslag, skriving og fjerning (ingen søk/utlisting). |
| `EntityAccessSource` | `authorized(request)` | MC-lagets per-entitet-tilgang NÅ (medlemskap/rolle, aktiv, i denne empire). Skal ikke svare om entiteter det ikke ble spurt om. |

## 5. Flagg, miljø og eierhandlinger

**Ingen flagg og ingen miljøvariabler.** Pakken er `DORMANT`: den har ingen importør (vakten i §6 feller en). Ingen eierhandling er nødvendig for denne leveransen, og ingenting skal gjøres på NAS-en.

For FREMTIDEN (ikke denne leveransen): MCE1 (lagring av tier + klasse D-handling + flagg), MCE2 (`/empire/*`, sesjonskobling, varige porter) og MCE3 (dashbord) legger til flagg, migrasjoner og eierhandlinger i egne runbooks, og hver oppdaterer tillatelseslisten og DORMANT-vaktene i `tripwires.test.ts` BEVISST i samme endring.

## 6. Tripwires (testfiler som feiler hvis Empire blir noe det aldri skal være)

Hver vakt har en positiv kontroll (syntetiske filer som SKAL felles), så en vakt som ikke lenger ser noe ikke kan bli stille grønn.
- **Importgraf (E17, N06):** ingen fil utenfor `modules/empire` refererer pakken (importer, dynamisk import, `require`, dypimport, relativ sti, `package.json`-avhengighet), unntatt en navngitt tillatelsesliste (i dag kun `vitest.config.ts`). `modules/{memory,knowledge,expertise,context,tool-gateway,policy,core}` og `packages/contracts` kan aldri stå på listen. Cachen kan dermed aldri bli retrieval-/minne-/ekspertkilde.
- **Navigasjonsgrant blir aldri verktøytoken (E18):** den ekte `PolicyGateway` nekter en forespørsel som bare bærer et grant eller et navigasjonsbevis (`invalid_identity_context`), et grant som `approval` nektes (også for en suveren eier: en medsendt approval MÅ verifisere, så et grant gjør aldri noe lettere), `@ts-expect-error`-linjer låser at grant/bevis ikke er tilordnelige til `IdentityContext`, `ToolExecuteRequest` eller `AuthorizationRequest`, og `modules/{policy,tool-gateway,core,memory,knowledge,context}` kjenner ikke pakken.
- **Strukturell renhet (N01, N02, N07):** pakken importerer kun `zod`, `@jarvis/contracts` og `node:crypto` (kun `createHash`); ingen systemklokke, tilfeldighet, nettverk, fil, timer, miljø, dynamisk kode, nøkkelhåndtering eller modulnivå-tilstand; ingen felt med credential-/secret-/token-navn i noen kontrakt; ingen eksport med identitets-/innloggings-/token-/credential-navn.
- **DORMANT:** ingen migrasjon nevner empire-tabeller, ingen `JARVIS_EMPIRE*` i konfigurasjon.

## 7. Verifikasjon og mutanter

Kommandoer (exit 0 i sandkassen 2026-12-01, hele repoet for typecheck og lint): `pnpm exec vitest run --maxWorkers=2 modules/empire/test`, `pnpm -r --workspace-concurrency=2 run typecheck`, `pnpm lint`, `pnpm check:containment`, og vaktene `modules/core/test/{d396-fake-export-guard,d398-vacuous-test-guard,d398-doc-banners,wpj-closure-matrix,d212-*,d240-*,d339-*}` og `packages/contracts/test/d423-runtime-deps-guard` (8 filer, 75 tester). gitleaks mot `origin/main..HEAD` gir ÉN falsk positiv (en domeneseparator-konstant som het `KEY_DOMAIN`, regel `generic-api-key`, commit `c826fa48`); konstanten er omdøpt, men historikken skrives ikke om, så lead må føre fingeravtrykket i `.gitleaksignore`.
Rød-først: K1/K2 (73 tester) og K3/K4/K5/K8 (90 av 91 feilet før kilden fantes) ble skrevet før koden. K6 og K7 ble skrevet etter koden; deres negative kontroll er mutantsettet: 131 distinkte mutasjoner (116 i kode, 15 brudd på tripwire-reglene i andre pakker), alle drept i sluttilstand. Én mutant overlevde i første kjøring (overflyt i par-tellerne = testhull, lukket med en test per tellertype og kjørt på nytt: drept). Driveren lagrer og gjenoppretter filene selv og er ikke en del av repoet.

## 8. NOT VERIFIED (ærlig grense)

- Ingenting er kjørt mot NAS, en ekte database eller ekte nøkkelmateriale. Ed25519-porten er kun prøvd med nøkler generert i minnet i testene; ingen enhetsnøkkel, passkey eller utstedernøkkel fra drift er brukt.
- `ProcessLocalReplayGuard`, `EpochBook` og `ProcessLocalAggregateCache` er prosess-lokale. Flere API-instanser trenger varige/delte implementasjoner av portene (MCE2/MCE3); `EpochBook` evicter aldri noe (en utkastet teller ville senke en epoke, et glemt tilbakekall ville gjøre et dødt grant levende) og vokser med antallet virkelige entiteter/brukere/sesjoner/enheter.
- Port-kall har ingen tidsavbrudd i pakken (en hengende port gir et hengende kall, aldri et bestått): kalleren setter frister.
- Styrke mot nøkkeltyveri (ekstraherbar enhetsnøkkel) er `EXTERNAL`/HF3 (passkeys, MC-1/MC-4/S1); pakken beviser kun at en signatur fra den registrerte nøkkelen finnes og er fersk.
- Tier-vokabularet (ressurser, dataklasser, regulatoriske flagg, authority-mapping) er en FORESLÅTT standard som eieren/MC-laget må godkjenne som del av sikkerhetskonstitusjonen (EV-0 er usignert).

## 9. Rollback

Rent å fjerne: slett `modules/empire/` og `docs/runbooks/WPMCE0_EMPIRE_CORE.md`, fjern alias-linjen `@jarvis/empire` i `vitest.config.ts` og importer-blokken `modules/empire` i `pnpm-lock.yaml`. Ingen migrasjon, ingen data, ingen flagg, ingen importør.

## 10. Beslutnings- og spørsmålsforslag (til lead; ikke ført i delte docs)

D-forslag: (1) tier lagres ÉN gang autoritativt (tabellen `entity_security_tiers`, MCE1); organisasjonens `security_tier` er avledet og aldri en andre skrivbar kilde (PC4); (2) grant-kontrakten bor i egen pakke og flyttes til `packages/contracts` av MCE2; (3) grantets levetid er en EGEN konstant på 5 minutter (tak, ikke konfig), aldri `SESSION_GRANT_TTL_MS`; (4) fire epoker som summer av monotone tellere; (5) same-tier-regelen og T4 aldri grantbar; (6) `jti` forbrukes sist, besittelsesbevis binder jti + enhet + sesjon + sett-hash + presentasjonstid; (7) tier-vokabularet er en konstitusjonsdel (endring = klasse D + revisjon, festet med sammendrag); (8) aggregat-cache: normaliserte KPI-er fra et metrikkregister, per-entitet-bevis ved lesing, push- og pull-ugyldiggjøring, TTL 60 s (tak 5 min).
Q-forslag: (a) hvem utstedet grantet i MCE2 (server-side utsteder vs. enhetssignert) og hvordan utsteders nøkkel roteres; (b) skal sterk PoP vente på ikke-ekstraherbar enhetsnøkkel (passkeys, S1) før `JARVIS_EMPIRE_GRANTS` kan slås på; (c) varig, delt replay-register (unik `jti`) og retensjon for revokasjonsfakta; (d) tabellstruktur for epoketellerne i MCE2; (e) hvem eier metrikkregisteret (definisjonene) for dashbordet i MCE3 og første sett av KPI-er; (f) eierens godkjenning av tier-vokabularet.
