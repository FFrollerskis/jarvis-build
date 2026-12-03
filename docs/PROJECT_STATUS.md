# PROJECT STATUS

Statusdokument (ADR-001 nivå 6), ikke et krav; den eneste status-/handoff-filen (CLAUDE.md: «kort, overskrives»). Skrevet om 2026-12-03 (docs bølge 3) fra 2 133 linjer (236 KB) til denne korte filen (JARVIS-145). **Historikken er ikke slettet: den ligger i git.** Den siste lange versjonen er `git show 9afb8af7:docs/PROJECT_STATUS.md`; eldre tilstander finnes med `git log -- docs/PROJECT_STATUS.md`. Beslutninger, spørsmål og funn har egne filer (se «Hvor står hva»); her står bare det som gjelder nå, og filen overskrives ved neste bølge.

## Aktiv status: bølge 3 (2026-12-03)

- **`main` = `db53ab58` (PR #49).** Syv pakker er MERGET siden bølge 2 (`main` `56823bc2`): lead, to-forelder-merge, eksakt HEAD-/base-guard, stående fullmakt D-497. Hver har uavhengig gjennomgang (to per pakke, bortsett fra DX1a med én bred og SHADOW1 med én sikkerhetsgjennomgang), fiks-runder og delta-gjennomgang der verdiktet krevde det. Små rettelser etter siste MERGE-verdikt er IKKE re-reviewet av en agent (lead leste diffen og kjørte tester og mutanter; per pakke i D-503…D-509).
- **Ingenting er `VERIFIED`:** ingen NAS-kjøring, ingen ekte leverandør, ingen ekte IdP, ingen ekte enhet. Alle nye flagg er AV og godtar bare en eksakt verdi. Ingen CI på GitHub (Actions er av; JARVIS-144): alt testbevis er lokalt (sandkasse som OS-brukeren `postgres`, embedded Postgres og falske kilder).

### Mergede pakker (PR → `main`; migrasjon; flagg; sist verifiserte tall fra PR-tekstene)

- **WP-HARD1** herdingspakke (D-503; #43 → `130f6227`; ingen migrasjon, ingen flagg): T1b (DA-1, DA-2, DA-3), GWERR (gatewayens feilgrener), klasse C-token-binding, SEC2b/N12 og sinker. `CODE_FIXED` (alltid på) og `PARTIAL` (SEC2b-rester). Hodet `7e97f47e`: HARD1-kjernen 60 filer/2 099 grønne; full kjøring på forelderen `050e05ea` (samme produksjonskode): 671 filer, 13 084 grønne, 5 røde (kjente). Ingen egen runbook: se `docs/runbooks/WPT1_REQUEST_DIGEST.md` §13.
- **WP-DX1a** korrelasjon, EventEnvelope v2, type-register og transaksjonell utboks (D-504; #44 → `cc025dc9`; migrasjon 250; ingen flagg): `BUILT_UNWIRED` og `DORMANT` (DX1b er ikke bygget). Hodet `54647628`: 512 filer, 9 758 grønne, 2 røde (kjente, lastfølsomme).
- **WP-EX0ac** `modules/expertise`, kuraterte ekspertpakker, rent bibliotek (D-505; #45 → `71d731ed`; ingen migrasjon, ingen flagg): `BUILT_UNWIRED`, `DORMANT` og `PARTIAL`. Hodet `612d7ed6`: `modules/expertise` 38 filer/1 291 tester; vaktsett 74 filer, 2 110 grønne, 1 rød (kjent, lastfølsom).
- **WP-MC1a** identitetsleverandør-adapter og generisk OIDC (D-506; #46 → `0ddce745`; migrasjon 170 og 171; `JARVIS_OIDC=on` og S1-porten `JARVIS_STEPUP_CHANNEL_BINDING=enforce`): `DORMANT` og `PARTIAL` (`link` ved IdP-brudd); INGEN identitetsleverandør er valgt. Hodet `b8ddabbb`, hele suiten: 1 356 filer, 26 968 grønne, 5 røde (kjente).
- **WP-MC2** organisasjonsskjema, medlemskap v2 og livssyklus (D-507; #47 → `6fd4c109`; migrasjon 160 og 161; `JARVIS_MC_MEMBERSHIP_V2=true`): `DORMANT` og `PARTIAL` (et verktøy-, oppgave- og sveipvern, IKKE en total skrivestopp). Hele suiten på `39c17225`: 1 375 filer, 27 262 grønne, 5 røde (4 kjente og 1 ekte kollisjon med MCE0-grensetesten, rettet i hodet `2dd5673d`).
- **WP-MC5a** plattformens hemmelighetsregister, platform-vault-port og rollen `jarvis_platform` (D-508; #48 → `9afb8af7`; migrasjon 172 og 173; `JARVIS_PLATFORM_VAULT=on`): `DORMANT`, `PARTIAL` og `BLOCKED_EXTERNAL` (verdiflyttingen er eierens S1 til S10); registeret er metadata og pekere, aldri verdier. Hele suiten på `3ce957a3`: 1 391 filer, 27 684 grønne, 5 røde (4 kjente og 1 ekte `wpt1-ledger-wiring` I02-grense, rettet i hodet `87ca2423`).
- **WP-SHADOW1** fast `search_path` på INVOKER-triggerfunksjoner (D-509; #49 → `db53ab58`; migrasjon 290; ingen flagg): `CODE_FIXED` (kode og test på `main`; migrasjonen anvendes av `migrate`; atferd uendret); `NOT VERIFIED` mot NAS-databasen; `REVOKE TEMP` er `DEFERRED`. Hodet `44021a7c`, hele suiten: 1 392 filer, 27 698 grønne, 4 røde (kun de kjente sandkassefeilene). Regelen gjelder alt nytt: hver NY trigger- eller DEFINER-funksjon bærer `SET search_path = pg_catalog, public, pg_temp` i sin egen definisjon.
- De røde er kjente sandkassefeil som også feiler på uendret `main`: `.gitignore`-vakter som feiler som `postgres` fordi git nekter «dubious ownership» (grønne som root) og lastfølsomme tester. Statisk (gitleaks, typecheck, lint og `check:containment`) var exit 0 per pakke.

### Atferd å kjenne til

- **Alltid på (ingen flagg):** migrasjonene 160, 161, 170 til 173, 250 og 290 anvendes av `migrate` (expand, forover-only; 250 skriver om `events` under ACCESS EXCLUSIVE: test først på en kopi av NAS-databasen). HARD1: skanneren fanger flere nøkkelformer, tekst kuttes ikke midt i et surrogatpar i verktøyparametre, klasse C-frigivelser er token-bundet, og gatewayen avviser ikke lenger et kall når en transport kaster en ikke-Error: en ikke-idempotent klasse C- eller D-mutasjon gir da et UKJENT utfall (`unverified`, retry blokkert til eieren har avgjort den).
- **Uendret fra bølge 2:** S1 står i `observe` (høyrisiko-flaggene har ingen effekt uten `enforce`; JARVIS-111 er `CODE_FIXED (DORMANT)`); AUTH2a og T1 er AV (flaggene), mens SEC2-skanneren, V2-grensene, OPS2a, S1 `observe`, T1 K6 og T1s to avvik fra `main` er alltid på også med flagg AV (`docs/OWNER_ACTIONS_HF1_HF2.md` §9); EV0 er ikke signert, og ingen eier- eller produksjonsnøkkel er laget; MCE0, DX1a og EX0ac har ingen importør. Den genererte Evolution-visningen av takene settes inn i denne filen først ved signering (N22; `docs/runbooks/EV0_CONSTITUTION_SIGNING.md` §6) og står ikke her ennå.
- **Programindeksen** (`report`): 41 funn på `main` (21 i bølge 2), 76 komponenter alle `NOT_VERIFIED`, ingen port er `PASS` (JARVIS-148).

### Revisjonen 2026-12-03 (eierens bestilling: full gjennomgang av alle mapper og filer)

Elleve funn er ført som JARVIS-138…148 i `docs/remediation/FINDINGS_LEDGER.md` (påstandene er kontrollert mot koden ved føring; ingen er `VERIFIED`). **P1 (eierens avgjørelse, `BLOCKED_EXTERNAL`):** personopplysninger og interne dokumenter i et offentlig repo (138; innholdet gjengis ikke) og backup (139: krypteringsnøkkelen ligger sammen med dataene, RPO ca. 24 timer). **P2:** `owner_control_state` uten RLS (140), ingen samlet utbetalingsgrense (141), Home Assistant `lock_set` og `alarm_set` uten step-up (142), Actions av (144, `BLOCKED_EXTERNAL`) og INVOKER-triggere uten fast `search_path` (146, `CODE_FIXED`: WP-SHADOW1 er merget, PR #49). **P3:** OCR-standard `PRIVATE` (143), dokumentbloat (145; denne filen er første del, `CODE_FIXED` delvis), fire pakker uten app-kobling (147) og programindeksen (148).

### Under arbeid (IKKE merget; føres først når merget)

- **«EV0 E3-fullføring»** (sondelisten for konstitusjon v1 endelig): **bygget og pushet; uavhengig gjennomgang pågår, ikke merget.** D-510 er reservert. **Konstitusjon versjon 1 MÅ IKKE signeres før denne er merget** (`docs/OWNER_ACTIONS_HF1_HF2.md` §10.3 punkt 1 og N22).
- Flere pakker bygges parallelt (blant annet WP-MC3, organisasjonssesjoner); de føres først når de er merget.

### Blokkeringer

Ingen `HARD_EXTERNAL_BLOCKER` stopper byggingen nå. `BLOCKED_EXTERNAL` (venter på eieren eller en ekstern part): personvern i det offentlige repoet og de to gamle grenene (JARVIS-138; E2), backup-nøkkelens plassering og RPO (JARVIS-139; E7), GitHub Actions (JARVIS-144; Q-77 pkt 3), valg av identitetsleverandør og databehandleravtale (E5; Q-101), MC5a-verdiflyttingen (S1 til S10; Q-103) og alt som krever NAS, en ekte leverandør eller en ekte enhet (E8).

### Eierens ordrer og EIER-punkter

- **D-496** (bygg ALT i HF1-HF6, riktig og komplett) og **D-497** (stående fullmakt: lead merger rutinemessige PR-er; `HARD_EXTERNAL_BLOCKER` og de ufravikelige reglene 1-12 er ikke omfattet) er **uendret**.
- **EIER-punkter som venter** (`docs/OWNER_ACTIONS_HF1_HF2.md` §9.3 og §10.3): E1 ikke signer konstitusjon v1 før EV0 og E3-fullføringen er merget; E2 repoet er offentlig (gjør det privat, anbefalt, eller godkjenn sletting av to grener med interne arbeidsnotater); E3 to historiske commits; E4 forretnings-e-postadressens standardverdi er hardkodet (i strid med D-34); E5 identitetsleverandør og databehandleravtale før `JARVIS_OIDC`; E6 tailnet-navnet; E7 backup-nøkkelens plassering og skjebnen til `ops/claude-worker`; E8 NAS-verifisering av en ekte kjede; E9 ikke slå `JARVIS_MC_MEMBERSHIP_V2` PÅ for eksterne organisasjoner før MC-9; E10 bekreft at en live betalingsnøkkel som ble limt inn i en chat i 2026-09 er rotert. (§10.3 har åtte punkter: E1, E2, E4, E5 og E7 til E10; E3 og E6 står fortsatt i §9.3.)

### Hvor står hva

- Regler og hierarki: `CLAUDE.md` og `docs/remediation/ADR-001-dokumenthierarki.md` (statusord og bevisregler: aldri `VERIFIED` uten artefakt).
- Beslutninger: `docs/DECISIONS_AND_ASSUMPTIONS.md` (siste D-509; D-510 er reservert). Spørsmål: `docs/OPEN_QUESTIONS.md` (siste Q-104; hvert punkt er merket «lead-avgjort (D-497)» eller «eier»). Funn: `docs/remediation/FINDINGS_LEDGER.md` (siste JARVIS-148).
- Status per punkt: `docs/CLOSURE_MATRIX_HF1_HF2.md` (§11 bølge 3). Eierhandlinger: `docs/OWNER_ACTIONS_HF1_HF2.md` (§10: N33 til N39 og de sju EIER-punktene).
- Runbooks i `docs/runbooks/`: `WPDX1_EVENT_ENVELOPE_OUTBOX.md`, `WPEX0AC_EXPERTISE_CORE.md`, `WPMC1A_OIDC_ADAPTER.md`, `WPMC2_ORG_SCHEMA.md`, `WPMC5A_PLATFORM_SECRETS.md` og `WPSHADOW1_TRIGGER_SEARCH_PATH.md`; HARD1 har ingen egen runbook (se `WPT1_REQUEST_DIGEST.md` §13, `WPSEC2_SECRET_SCAN.md` og `WPAUTH2A_CLASS_C.md`).

### Tidligere bølger (kort; detaljer i git og i D-, Q- og JARVIS-radene)

- **Bølge 2** (2026-12-01; `main` `56823bc2`): ti pakker: V2 (D-488, #27), PGA (D-498, #29), OPS2a (D-490, #32), S1 (D-499, #33), MC8a (D-500, #34 og #37), AUTH2a (D-501, #35), EV0 (D-502, #36), SEC2 (D-487, #38), T1 (D-489, #39) og MCE0 (D-491, #41); Q-87…Q-97; JARVIS-122…131. Fire fiks-runder er ikke re-reviewet av en agent: V2 fiks 2, MCE0 fiks 2, AUTH2a fiks 2 og EV0 fiks 3.
- **Bølge 1** (2026-11-26): stabelen PR #19 til #25 (N1b, G2c, G1c, FIN2, G4b, G3b og P3; D-481…D-486 og D-495) merget som #25 (`a5ef98b3`); docs bølge 1 som #26 (`c1fc1523`); #28 (`4d828c1c`) fjernet ekte infrastruktur-identifikatorer fra HEAD.
- **Før det:** byggeprogrammet etter D-470 (K, H1/H2, I, B3, D3, G1 til G4, N1, A1 og G1b), HF1/HF2-programmet (D-450), remedieringen (D-374 og utover) og GitHub-kontobyttet (D-478). Alt ligger i git og i D-radene.

### Neste

1. **Lead:** fullfør gjennomgang og verifisering av «EV0 E3-fullføring», merge den og før D-510 i docs.
2. **Eier:** `docs/OWNER_ACTIONS_HF1_HF2.md` §10: NAS-oppdatering etter `docs/runbooks/NAS_UPDATE_HF1_HF2.md` (migrasjon 250 testes på en kopi først), så N33 til N38 i den anbefalte rekkefølgen, de åtte EIER-punktene og Q-98…Q-104; S1 `enforce` (N23) er forutsetning for `JARVIS_OIDC`.
3. **Byggeprogrammet** fortsetter etter D-496 og D-497: DX1b, EX0b og EX1, MC3 (sesjoner; under bygging), MC1b, MC-7, MC-9 og AUTH2b (rekkefølgen er leads; alt nytt er AV og `NOT VERIFIED`).
4. **Oppfølging fra revisjonen:** JARVIS-138…148 (P1 er eierens: E2 og E7).
5. **Dokumentbloat (resten av JARVIS-145):** DECISIONS, OPEN_QUESTIONS, RUNTIME_GATES og IMPLEMENTATION_PLAN er fortsatt store (egen pakke WP-DOC1).
