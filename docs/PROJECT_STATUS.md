# PROJECT STATUS

Statusdokument (ADR-001 nivå 6), ikke et krav; den eneste status-/handoff-filen (CLAUDE.md: «kort, overskrives»). Overskrevet 2026-12-04 (docs bølge 4; rettet 2026-12-09 etter den uavhengige docs-reviewen); den forrige bølgen krympet filen fra 2 133 linjer (236 KB) til en kort fil (JARVIS-145). **Historikken er ikke slettet: den ligger i git.** Den siste lange versjonen er `git show 9afb8af7:docs/PROJECT_STATUS.md`; eldre tilstander finnes med `git log -- docs/PROJECT_STATUS.md`. Beslutninger, spørsmål og funn har egne filer (se «Hvor står hva»); her står bare det som gjelder nå, og filen overskrives ved neste bølge.

## Aktiv status: bølge 4 (2026-12-04)

- **`main` = `a9c9602f` (PR #54).** Fire PR-er er MERGET siden bølge 3 (`main` `cecf0304`; docs bølge 3 er PR #50): lead, to-forelder-merge, eksakt HEAD-/base-guard, stående fullmakt D-497. Rettelsene etter siste MERGE-verdikt er IKKE re-reviewet av en agent (lead leste diffen og kjørte tester og mutanter): fiks-runde 5 i «EV0 E3-fullføring», fiks-runde 2 i MC3 (kun tester) og fiks-runde 1 i JX0; tripwire-reparasjonen er aldri gjennomgått av en agent (D-510 til D-513).
- **Ingenting er `VERIFIED`:** ingen NAS-kjøring, ingen ekte IdP, ingen ekte enhet. Det nye flagget `JARVIS_MC_ORG_SESSIONS` er AV og godtar bare eksakt `true` (`JARVIS_MC_SWITCH_STEPUP=always` er en valgfri skjerping). MEN migrasjon 162 (MC3) anvendes av `migrate` også med flagget AV. Ingen CI på GitHub (Actions er av; JARVIS-144): alt testbevis er lokalt (sandkasse som OS-brukeren `postgres`, embedded Postgres og falske kilder).

### Mergede pakker i bølge 4 (PR → `main`; migrasjon; flagg; sist verifiserte tall fra PR-tekstene)

- **«EV0 E3-fullføring»** (D-510; #51 → `1dcd26bf`; ingen migrasjon, ingen flagg, ingen kjøretidskode): sondelisten for konstitusjon versjon 1 er ENDELIG (167 fil-sonder, 23 katalog-sonder, 67 mønstre, 142 manifestregler, 13 E3-handlinger). `CODE_FIXED` og `DORMANT`; **ingenting er signert**. Hodet `1d585d01`: kjedebit c2 267 filer/5 572 grønne (2 røde, kjente) og c5 136 filer/3 229 grønne; c1, c3 og c4 ble hoppet over (D-513); monotoni 0 løsere (85 filer E2 → E3); mutanter 90/90 og alle sett omkjørt 149/149.
- **Tripwire-reparasjonen** (D-513; #52 → `72c92de8`; kun en testfil): empire-tripwiren ble rød på `main` etter #51 og er reparert med en lukket liste. `CODE_FIXED`. `modules/empire/test` 18 filer/654 grønne.
- **WP-MC3** org-sesjoner, org-switch, medlemskapsliste og IdP-degradert regel (D-511; #53 → `44761fa2`; migrasjon 162; `JARVIS_MC_ORG_SESSIONS=true`, krever `JARVIS_MC_MEMBERSHIP_V2`): `DORMANT` og `PARTIAL` (IdP-helse-wiring og IdP-innlogging → grant-bro er `DEFERRED`). Hele suiten i fem deler på `2b23b0d7`: c1 306 filer/5 067, c2 279/5 993, c3 311/5 852, c4 379/8 075 og c5 136/3 228 grønne (kun kjente røde og den reparerte tripwiren); hodet `7170a647`: de 21 MC3-testfilene 518 grønne.
- **WP-JX0** fullføringsrevisjon og baseline for JX-programmet (D-512; #54 → `a9c9602f`; ingen migrasjon, ingen flagg, ingen kjøretidskode): kravmatrise på 102 rader som data (91 låst scope), single-owner- og aktiveringsvakt og NAS-baseline J00 til J10. `BUILT_UNWIRED`, `DORMANT` og `NOT VERIFIED` (baselinen er ikke kjørt). Hele suiten på `c9e5bfd6`: c1 302 filer/5 019, c4 379/8 077 og c5 139/3 317 grønne, c2 og c3 kun kjente røde; hodet `aa4b84d0`: `wpjx0-*` og `ops/acceptance/test` 12 filer/374 grønne.
- De røde er kjente sandkassefeil som også feiler på uendret `main`: `.gitignore`-vakter som feiler som `postgres` fordi git nekter «dubious ownership» (`break-glass-guard` og `wpc3-review1-hardening` F10a/b/c; grønne som root) og lastfølsomme tester (`wpsec2-fix2-scaling`, `embedded-postgres-port-lease` og `wpv2-main-process`). Statisk (gitleaks, typecheck, lint og `check:containment`) var exit 0 per pakke.

### Atferd å kjenne til

- **Alltid på (ingen flagg):** migrasjonene 160, 161, 170 til 173, 250 og 290 fra bølge 3 og nå 162 (ren expand, forover-only; `ADD CONSTRAINT ... CHECK` tar en kort ACCESS EXCLUSIVE-lås på `session_grants`: kjør `migrate` i et rolig øyeblikk, ikke midt i innlogging; 250 skriver om `events`: test først på en kopi av NAS-databasen). HARD1-endringene fra bølge 3 gjelder fortsatt (`docs/OWNER_ACTIONS_HF1_HF2.md` §10).
- **Uendret:** S1 står i `observe`; AUTH2a og T1 er AV (flaggene), mens SEC2-skanneren, V2-grensene, OPS2a, S1 `observe` og T1 K6 med T1s to avvik fra `main` (`sendTelegram` skriver en rad pr. del, og en ferdigstilling som treffer 0 rader gir `ledger_finalize_failed`; D-489 punkt 8) er alltid på også med flagg AV (`docs/OWNER_ACTIONS_HF1_HF2.md` §9); **EV0 er ikke signert, men konstitusjon versjon 1 kan nå signeres** (N40); MCE0, DX1a og EX0ac har ingen importør; JX0-dataene leses aldri av kjøretiden. Den genererte Evolution-visningen av takene settes inn i denne filen først ved signering (`docs/runbooks/EV0_CONSTITUTION_SIGNING.md` §6) og står ikke her ennå.
- **Programindeksen** (`report`) på `a9c9602f`: 39 funn (42 på `cecf0304` etter bølge 3; MC3 tok bort tre foreldede fingeravtrykk), 78 komponenter alle `NOT_VERIFIED`, ingen port er `PASS` (JARVIS-148).

### Under arbeid (IKKE merget; føres først når merget; D-514 til D-517 er reservert til dem)

Øyeblikksbilde per 2026-12-09 (rettet etter den uavhengige docs-reviewen); det eldes fort. Gjeldende tilstand står i PR-ene når lead åpner dem, og i D-, Q- og JARVIS-radene først når pakkene er merget.

- **MC13a** (Security Event Plane-bibliotek): bygget; uavhengige gjennomganger, fiks-runde 1 og første delta-gjennomgang er gjort, fiks-runde 2 er ferdig og pushet, og **delta-gjennomgang 2 pågår**.
- **CI0** (grensesnittrevisjon): bygget; den uavhengige gjennomgangen er ferdig (MERGE ETTER FIKSER), og **fiks-runde 1 pågår**.
- **MC4a** (enhetstillit): bygget; begge uavhengige gjennomganger er ferdige (MERGE ETTER FIKSER), og **fiks-runde 1 pågår**.
- **MC7** (authority v2): **under bygging**, stablet på MC4a.
- Regel for alle fire (D-513 (b)): bygger en pakke noe en JX-matriserad kaller «mangler», MÅ raden og skjerven oppdateres i SAMME PR (`wpjx0-matrix` vakt (f) feller ellers); `main` forward-merges inn og de repo-skannende vaktene kjøres før merge.

### Blokkeringer

Ingen `HARD_EXTERNAL_BLOCKER` stopper byggingen nå. `BLOCKED_EXTERNAL` (venter på eieren eller en ekstern part): signering og CODEOWNERS-aktivering (E1 og E11), personvern i det offentlige repoet og grenhistorikken (JARVIS-138; E2), eier-unntaket under degradert IdP før en helsekilde kobles på (E12), backup-nøkkelens plassering og RPO (JARVIS-139; E7), GitHub Actions (JARVIS-144; Q-77 pkt 3), valg av identitetsleverandør og databehandleravtale (E5; Q-101), MC5a-verdiflyttingen (S1 til S10; Q-103), NAS-baselinen for JX0 med RPO og RTO (E13) og alt som krever NAS, en ekte leverandør eller en ekte enhet (E8).

### Eierens ordrer og EIER-punkter

- **D-496** (bygg ALT i HF1-HF6, riktig og komplett) og **D-497** (stående fullmakt: lead merger rutinemessige PR-er; `HARD_EXTERNAL_BLOCKER` og de ufravikelige reglene 1-12 er ikke omfattet) er **uendret**.
- **EIER-punkter som venter** (§9.3, §10.3 og §11.3 i `docs/OWNER_ACTIONS_HF1_HF2.md`; 13 totalt): E1 **konstitusjon versjon 1 kan nå signeres** (N22 og N40); E2 repoet er offentlig (gjør det privat, anbefalt, eller godkjenn sletting av to grener; JX0-historikken har dessuten korte planformuleringer i 18 linjer); E3 to historiske commits; E4 forretnings-e-postadressens standardverdi er hardkodet (i strid med D-34); E5 identitetsleverandør og databehandleravtale før `JARVIS_OIDC`; E6 tailnet-navnet; E7 backup-nøkkelens plassering og skjebnen til `ops/claude-worker`; E8 NAS-verifisering av en ekte kjede; E9 ikke slå `JARVIS_MC_MEMBERSHIP_V2` PÅ for eksterne organisasjoner før MC-9, og ikke `JARVIS_MC_ORG_SESSIONS` før MC-7 og MC-9; E10 bekreft at en live betalingsnøkkel som ble limt inn i en chat i 2026-09 er rotert; E11 CODEOWNERS-aktivering (40 nye linjer, 142 totalt); E12 eier-unntaket under degradert IdP; E13 NAS-baseline for JX0 og RPO/RTO.

### Hvor står hva

- Regler og hierarki: `CLAUDE.md` og `docs/remediation/ADR-001-dokumenthierarki.md` (statusord og bevisregler: aldri `VERIFIED` uten artefakt).
- Beslutninger: `docs/DECISIONS_AND_ASSUMPTIONS.md` (siste D-513; D-514 til D-517 er reservert). Spørsmål: `docs/OPEN_QUESTIONS.md` (siste Q-107; hvert punkt er merket «lead-avgjort (D-497)» eller «eier»). Funn: `docs/remediation/FINDINGS_LEDGER.md` (siste JARVIS-158).
- Status per punkt: `docs/CLOSURE_MATRIX_HF1_HF2.md` (§12 bølge 4). Eierhandlinger: `docs/OWNER_ACTIONS_HF1_HF2.md` (§11: N40 til N43 og seks EIER-punkter).
- Runbooks i `docs/runbooks/`: `WPMC3_ORG_SESSIONS.md`, `WPJX0_COMPLETION_AUDIT.md`, `WPEV0_AUTHORITY_HARDENING.md` (§1d og §1e) og `EV0_CONSTITUTION_SIGNING.md` (§1b og §1c); bølge 3: `WPDX1_EVENT_ENVELOPE_OUTBOX.md`, `WPEX0AC_EXPERTISE_CORE.md`, `WPMC1A_OIDC_ADAPTER.md`, `WPMC2_ORG_SCHEMA.md`, `WPMC5A_PLATFORM_SECRETS.md` og `WPSHADOW1_TRIGGER_SEARCH_PATH.md` (HARD1 har ingen egen runbook: se `WPT1_REQUEST_DIGEST.md` §13).

### Tidligere bølger (kort; detaljer i git og i D-, Q- og JARVIS-radene)

- **Bølge 3** (2026-12-03; `main` `cecf0304`): HARD1 (D-503, #43), DX1a (D-504, #44), EX0ac (D-505, #45), MC1a (D-506, #46), MC2 (D-507, #47), MC5a (D-508, #48) og SHADOW1 (D-509, #49); docs som #50; Q-98…Q-104; JARVIS-132…148 (revisjonen av alle mapper og filer: JARVIS-138…148).
- **Bølge 2** (2026-12-01; `main` `56823bc2`): ti pakker: V2 (D-488, #27), PGA (D-498, #29), OPS2a (D-490, #32), S1 (D-499, #33), MC8a (D-500, #34 og #37), AUTH2a (D-501, #35), EV0 (D-502, #36), SEC2 (D-487, #38), T1 (D-489, #39) og MCE0 (D-491, #41); Q-87…Q-97; JARVIS-122…131.
- **Bølge 1** (2026-11-26): stabelen PR #19 til #25 (D-481…D-486 og D-495) merget som #25 (`a5ef98b3`); docs bølge 1 som #26. **Før det:** byggeprogrammet etter D-470, HF1/HF2-programmet (D-450), remedieringen (D-374 og utover) og GitHub-kontobyttet (D-478); alt ligger i git og i D-radene.

### Neste

1. **Eier:** `docs/OWNER_ACTIONS_HF1_HF2.md` §11: NAS-oppdatering (`docs/runbooks/NAS_UPDATE_HF1_HF2.md`; migrasjon 250 først på en kopi av NAS-databasen, og 162 i et rolig øyeblikk), så N42 (JX0-baselinen og RPO/RTO), N40 (signering av konstitusjon versjon 1), N41 (MC3 på en TEST-tenant, etter N37), de seks EIER-punktene og Q-105…Q-107; S1 `enforce` (N23) er forutsetning for `JARVIS_OIDC`.
2. **Lead:** fullfør MC13a delta-gjennomgang 2, CI0- og MC4a-fiksene og MC7-gjennomgangen, og kjedeverifiseringen (full c1 til c5, D-513 (a)); docs bølge 5 fører D-514…D-517 når de er merget.
3. **Byggeprogrammet** fortsetter etter D-496 og D-497: DX1b, EX0b og EX1, MC1b, MC-9 og AUTH2b (`class-c-*`-adaptere flatt), og JX-pakkene JX1a, JX3a og JX5a (matrisen sier hvilke rader hver eier); alt nytt er AV og `NOT VERIFIED`.
4. **Oppfølging:** JARVIS-138…158 (P1 er eierens: E2 og E7; åpne P2 fra revisjonen: 140 `owner_control_state` uten RLS, 141 utbetalingsgrense, 142 Home Assistant uten step-up og 144 Actions av, `BLOCKED_EXTERNAL`); dokumentbloat (resten av JARVIS-145: DECISIONS, OPEN_QUESTIONS, RUNTIME_GATES og IMPLEMENTATION_PLAN er fortsatt store; egen pakke WP-DOC1).
