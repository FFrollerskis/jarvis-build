# Programkonflikter: register over motstrid mellom de seks governing planene og repoets regler

> **Dokumentstatus (ADR-001 addendum 1 §7.5, D-523):** sporingsdokument (statusdokument, nivå 6 i [ADR-001 §7.3](remediation/ADR-001-dokumenthierarki.md)), **ikke et krav**. Registeret kan aldri svekke en D-beslutning, «Ufravikelige regler» 1-12 i `CLAUDE.md` eller ADR-001 §2.1. `IMPLEMENTED_SAFE_DEFAULT` betyr kode, konfigurasjon og tester på `main`; det betyr ikke kjørt mot NAS eller live (`NOT VERIFIED`) og ikke at en plan-funksjon er aktivert. Opprettet 2026-12-16 av WP-ADOPT1; radene er kontrollert mot `main` per `81b36cda`.

## 1. Hva registeret er

HF6 §24.2 krever at to regler fra ulike planer som fortsatt kolliderer, føres som en `PROGRAM_CONFLICT` med scope, eier, berørte versjoner og kontrakter og midlertidig degradert oppførsel, uten stille vinner. Dette dokumentet er det registeret (ADR-001 addendum 1 §7.5): **en konflikt som ikke står her er ikke avgjort**. Hver rad har en trygg standard som gjelder til raden lukkes.

**Hva en rad er:** en motstrid mellom (a) to av de seks planene, (b) en plan og en D-beslutning, en av «Ufravikelige regler» 1-12 eller ADR-001 §2.3, eller (c) en plan og repoets faktiske tilstand der valget har sikkerhets-, eier- eller datagrensekonsekvens. **Hva som ikke er en rad:** rene byggehull i en plan, leverandørvalg (regel 12 og D-64-porten) og vanlig byggerekkefølge; de hører hjemme i pakkenes egne rapporter og i `PROJECT_STATUS.md`.

**Rad-id:** `PCF-<plan>-<nn>`, der `<plan>` er 1-6 (HF1-HF6) og `<nn>` har to sifre. Nummeret følger planens egen konfliktnummerering i analysen av planen: HF2 PC1 er `PCF-2-01`, HF3 PC-1 er `PCF-3-01`, HF6 punkt 12 er `PCF-6-12`, og HF4-notatet om registerdisiplin er `PCF-4-08`. HF1 har ingen egen konfliktnummerering utover motstriden som ADR-001 §4 (X-01 og X-02) allerede fører (`PCF-1-01`); senere funn får neste ledige nummer (`PCF-1-02`). Id-en trengs fordi «PC-n» alene er tvetydig i repoet: HF3 og HF5 bruker begge PC-2, PC-3 og PC-5 om ulike saker (D-512 punkt 7, Q-107). En `PCF`-id er en radnøkkel her, ikke en styringsid: repoets `D-nnn` er den eneste (D-523 punkt d).

**Kilder:** analysene av hver plan (utenfor repoet, fordi planteksten er privat, Q-97) og repoets egne D-rader, Q-rader og kode. Radene er skrevet i egne ord uten sitater; plan-interne id-er (`D-MC-07`, `D-PROG-05`, `EV-9`) står som referanser til planen, aldri som repoets D-numre.

## 2. Konfliktprosedyren

Prosedyren står én gang, i [ADR-001 addendum 1 §7.5](remediation/ADR-001-dokumenthierarki.md) (HF6 §24.2, parafrasert); registeret gjengir den ikke. Kort: nivå 1 og 2 i §7.3 (D-beslutninger og «Ufravikelige regler» 1-12) og ADR-001 §2.1 (strengeste sikkerhetsregel vinner til eieren navngir regelen som viker) gjelder FØR trinnene og setter ingen plan over seg; trinnene avgjør bare motstrid mellom planene; kolliderer to regler likevel, føres en rad her med scope, eier, versjoner, kontrakter og en midlertidig, nedgradert oppførsel. Ingen stille vinner.

**Kanonisk eier** i hver rad er domeneeieren etter §24.1 (hvilken plan som avgjør hva står i §7.5 trinn 3 til 6; en rad navngir eieren selv).

**Trinn 3 og 5 i §7.5 er kandidater til regelerstatning** (Q-86 pkt 2): en rad som ville latt HF3-forrang eller HF1-forrang overstyre en D-beslutning, en av reglene 1-12 eller ADR-001 §2.3, står som `OPEN_OWNER` med trygg standard og blir aldri avgjort av registeret.

## 3. Statusvokabular (bare disse fem)

| Status | Betyr | Hvem handler | Krav til raden |
|---|---|---|---|
| `RESOLVED_BY_ADOPTION` | D-523 (med ADR-001 addendum 1) løser konflikten (delvis på leads tolkning i D-523 pkt d, med eierens veto-rett); ingen kode gjenstår. | ingen | D-523 og berørt avsnitt er nevnt. |
| `IMPLEMENTED_SAFE_DEFAULT` | Kode, konfigurasjon og/eller tester på `main` implementerer den trygge standarden. Ikke verifisert mot NAS eller live, og ikke en aktivering av planens funksjon: standarden er normalt dormant eller bak flagg AV. | lead vedlikeholder raden | filer og D-nnn er oppgitt og kontrollert (finnes). |
| `OPEN_OWNER` | Løsningen krever eierens egen handling: navngitt D-beslutning om en regel som skal vike, nøkkel eller konto, betaling, jus, fysisk handling eller NAS, eller repoinnstilling. Trygg standard gjelder til da. | eieren | lenke til Q-nn. |
| `OPEN_LEAD` | Lead kan avgjøre under D-497 (`[lead-avgjort (D-497)]`; eieren kan nedlegge veto). Trygg standard gjelder til da. | lead | trygg standard og hva som avgjør raden. |
| `DEFERRED` | Hører til en navngitt senere pakke; trygg standard gjelder til pakken er bygget. | lead (pakkeordren) | pakken er navngitt. |

**Regler for en status:** (1) `RESOLVED_*` og `IMPLEMENTED_*` settes bare når beviset er funnet i repoet; ved tvil er raden `OPEN_*` med trygg standard. (2) Ingen rad sier at en plan «vinner» over en sikkerhetsregel: reglene 1-12 og ADR-001 §2.1 gjelder. (3) Alle kandidater til regelerstatning er `OPEN_OWNER` med trygg standard, aldri avgjort her. (4) `OPEN_OWNER` brukes ikke for rutinevalg, bare for det eieren alene kan gjøre (D-497 punkt 2).

## 4. Slik føres en ny rad

1. Ta neste ledige nummer i planens gruppe (§5); endre aldri nummeret på en eksisterende rad.
2. Fyll alle åtte felt. Skriv i egne ord uten sitater fra planene, og uten personnavn, slektskap, firmanavn, e-post, verter eller telefonnumre (repoet er offentlig, Q-97): bruk «eieren», «ekstern pilot-organisasjon», «ekstern tenant» og «Platform Operator».
3. Sett status etter §3. `IMPLEMENTED_SAFE_DEFAULT` krever at filene og D-raden du oppgir finnes (`ls`, `rg`) og at en test eller en konfigurasjon faktisk binder standarden.
4. En rad lukkes bare av en navngitt D-beslutning eller av kode og tester som implementerer den trygge standarden. Slett ikke en lukket rad: endre status og referanse.
5. Tell om oppsummeringen i §6 maskinelt i samme endring:

```sh
grep -c '^#### PCF-' docs/PROGRAM_CONFLICTS.md
grep -o '^- \*\*Status:\*\* `[A-Z_]*`' docs/PROGRAM_CONFLICTS.md | sort | uniq -c
awk '/^#### PCF-/{p=substr($2,5,1)} /^- \*\*Status:\*\* /{match($0,/`[A-Z_]+`/); print "HF" p, substr($0,RSTART+1,RLENGTH-2)}' docs/PROGRAM_CONFLICTS.md | sort | uniq -c
```

## 5. Radene

Hver rad har de samme åtte feltene. «Midlertidig oppførsel» er den trygge standarden som gjelder til raden lukkes. Komponent-id-ene er fra `config/program/components/`; «ingen komponent» betyr at indeksen ikke har en eier for saken ennå.

### 5.1 HF1 (2 rader)

HF1 er kilden til eierens autonomi. De øvrige radene i ADR-001 §4 har en interimsløsning der (X-03, X-04, X-05) eller er dekket under (X-21 av `PCF-6-12`; X-09 følger regel 12) og føres ikke dobbelt.

#### PCF-1-01 · Eierens standardautonomi mot signert godkjenning og bekreftelse

- **Konflikt:** HF1 legger opp til at eieren handler uten godkjenning som standard i egen tenant. Regel 2 (klasse D håndheves i kode med signert godkjenningsobjekt) og regel 8 (ingen destruktive handlinger uten eksplisitt bekreftelse) står mot dette prinsippet, slik ADR-001 §4 X-01 og X-02 allerede fører.
- **Planer og §:** HF1 (autonomiprinsippet); HF6 §24.2 trinn 5; ADR-001 §2.1, §4 X-01 og X-02; D-496 punkt 3.
- **Kanonisk eier (§24.1):** HF1 for eierens autonomi innen legitim authority; planens forrang gjelder ikke mot reglene 1-12 før eieren navngir regelen som viker.
- **Komponenter og kontrakter:** `core.policy`, `core.owner-controls`, `core.tool-gateway`; modellflaten `MODEL_SURFACE_ALLOWLIST` (ADR-001 §2.3 punkt 1).
- **Midlertidig oppførsel:** regel 11 (D-41) gjelder uendret på eierflater, uten kunstig godkjenningssperre; modellflater har ingen klasse B-D-handlinger og ingen skrivende verktøy; klasse D håndheves i kode; destruktive handlinger krever bekreftelse. Strengeste regel vinner (§2.1).
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-86 pkt 2, Q-114 pkt 1; ADR-001 §2.1 og §2.3; D-41, D-496.
- **Hvem avgjør:** eieren, med en navngitt D-beslutning om hvilken regel som viker; uten den er det ingen endring.

#### PCF-1-02 · Innsamling av personlig kontekst mot personvernkravet

- **Konflikt:** HF1 (UA-8) legger opp til en kontekstmotor som samler personlig kontekst (sted, enhet, møte og aktivitet). Innsamlingen er en ny behandling av personopplysninger, og kravet om vurdering av personvernkonsekvenser og eierens beslutning før den kobles inn (D-635) står mot å slå den på.
- **Planer og §:** HF1 UA-8; `docs/UA8_PERSONAL_TWIN_DPIA.md`; ADR-001 §2.1.
- **Kanonisk eier (§24.1):** HF1 for funksjonen; planen gir ikke rett til å behandle nye personopplysninger før vurderingen og beslutningen foreligger.
- **Komponenter og kontrakter:** `ua.context` (dormant); `modules/context`, tabellen `context_observations`; pakken `WP-CTX1`.
- **Midlertidig oppførsel:** innkoblingen er frosset (`WP-CTX1`): ingen produksjonskode skriver observasjoner, `JARVIS_PERSONAL_CONTEXT` har ingen effekt, og sted, møte og aktivitet står som «ukjent» i tilstedeværelsen (D-634).
- **Status:** `OPEN_OWNER`
- **Referanse:** D-464, D-634, D-635, Q-114 pkt 6; `config/program/components/ua.context.json`, `docs/runbooks/WPWIRE1A_DEAD_ENDS.md`.
- **Hvem avgjør:** eieren, med en vurdering av personvernkonsekvenser (DPIA) og en navngitt beslutning; uten den er det ingen endring.

### 5.2 HF2 (12 rader)

#### PCF-2-01 · Selvendring og autonom utrulling mot «ingen autonom selvmodifikasjon»

- **Konflikt:** HF2 bygger selvendring (EV-6), kontrollert utrulling (EV-8), autonomitrinn H3 (EV-9) og eierstyring av evolusjon (EV-23). ADR-001 §2.3 punkt 2, D-397 og containment-vakten forbyr at dette kobles til aktiv kjøretid; HF6 §24.2 trinn 4 gir HF2 forrang for selvendring, men §2.1 gjelder til eieren navngir regelen som viker.
- **Planer og §:** HF2 EV-6, EV-8, EV-9 (H3), EV-23; HF6 §24.2 trinn 4; ADR-001 §2.3 punkt 2.
- **Kanonisk eier (§24.1):** HF2.
- **Komponenter og kontrakter:** `ev.self-modification` (frozen), `ev.safety-constitution` (dormant), `ev.evolution-gates`.
- **Midlertidig oppførsel:** bibliotekene er dormant og konstrueres aldri i oppstarten; `ops/security/check-containment.mjs` forbyr selvmodifikasjon i aktiv flate; konstitusjonen er usignert; aktivering krever en navngitt D-beslutning, D-32 `VERIFIED` og signert EV-0.
- **Status:** `OPEN_OWNER`
- **Referanse:** D-397, D-406, D-502, D-510; Q-114 pkt 3; N22 i `docs/OWNER_ACTIONS_HF1_HF2.md`; `docs/runbooks/EV0_CONSTITUTION_SIGNING.md`.
- **Hvem avgjør:** eieren (navngitt D-beslutning; signeringen av konstitusjonen er eierens egen handling).

#### PCF-2-02 · Budsjettak i statusdokumentet mot Authority Plane

- **Konflikt:** HF2 plasserer budsjettakene både i statusdokumentet og som signert grense i Authority Plane. Et markdown-dokument kan ikke være autoritet for en grense.
- **Planer og §:** HF2 §29 og §5; ADR-001 §2.3 punkt 4.
- **Kanonisk eier (§24.1):** HF2 for budsjettlåsene i endringsstyringen, innenfor Authority Plane (HF3).
- **Komponenter og kontrakter:** `ev.safety-constitution` (budsjettlåser), `ev.self-model`.
- **Midlertidig oppførsel:** det signerte manifestet er kilden til takene (i øre); harde tak ligger i kode (`BUDGET_HARD_CEILINGS`, 1000 kr/mnd per kostkategori) og et manifest over taket avvises; `PROJECT_STATUS.md` er en generert visning (generatoren finnes, ingen markørblokk er lagt inn ennå). Kostgrensen i ADR-001 §2.3 punkt 4 (3000 kr/mnd) står uendret.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-502, D-510; `modules/self-modification/src/constitution.ts`, `modules/self-modification/src/budget-lock.ts`, `modules/self-modification/test/ev0-budget-caps.test.ts`, `ops/evolution/project-status-block.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder. Manifestets verdier gjelder først når eieren har signert konstitusjonen (N22).

#### PCF-2-03 · Læring fra tilbakemelding og A/B-forsøk i drift (EV-13) mot frossen selvendring

- **Konflikt:** EV-13 (personlighetsmotor) lar tilbakemelding og A/B-forsøk justere atferd i drift. D-214 (selvendring uten gjennomgang er frosset, D-397) og ADR-001 §2.3 punkt 1 (modellflater lesende) forbyr at en modell eller automatikk endrer seg selv uten eierkontroll.
- **Planer og §:** HF2 EV-13; ADR-001 §2.3 punkt 1; D-214.
- **Kanonisk eier (§24.1):** HF2.
- **Komponenter og kontrakter:** `ev.evolution-gates` (rene beslutningsfunksjoner, ingen utførelse), `ev.self-modification` (frozen), `core.model-gateway`.
- **Midlertidig oppførsel:** EV-13 er bygget som dormant, versjonert tonelag der justeringer bare kan røre tone og ukjente nøkler avvises; tilbakemeldingsinnhenting, lagring og eier-aksept er ikke bygget; auto-merge-veien forblir frosset.
- **Status:** `DEFERRED`
- **Referanse:** D-214, D-397, D-419; `modules/self-modification/src/evolution/personality.ts`; `docs/CLOSURE_MATRIX_HF1_HF2.md`.
- **Hvem avgjør:** lead i den senere EV-13-pakken; skal en regel vike, gjelder `PCF-2-01`.

#### PCF-2-04 · Utfallslager (EV-11) mot utfallsspor i HF6, HF5 og HF4

- **Konflikt:** EV-11 skal eie utfallsdata, men HF6 har et eget utfallsevidens-spor, HF5 en egen virkningshendelse og HF4 (EX-8) egne utfallsmål. Planene krever ellers ett eierskap per funksjon (D-PROG-02).
- **Planer og §:** HF2 EV-11; HF6 CI-1; HF5 JX-6; HF4 EX-8; D-PROG-02.
- **Kanonisk eier (§24.1):** HF2 (EV-11 eier utfallslageret); de andre projiserer.
- **Komponenter og kontrakter:** `ev.outcome-ledger` (dormant, D-547) eier EV-11-lageret, og `config/continuity/single-owner.json` fører funksjonen `outcome_evidence` på den; `ci.experience-ledger` eier ingen utfallstabell (`ci_outcome_evidence` er fjernet fra manifestet, og lesing via leseporten `OutcomeLedgerReader` er ikke koblet ennå); `jx.impact-ledger` er planned.
- **Midlertidig oppførsel:** ingen plan bygger en utfallstabell før ett eierskap er ført i indeksen; HF6-projektorer poller kildetabeller til leseporten er koblet; duplicate-owner-skanningen (PG1) fanger et dobbelt krav.
- **Status:** `OPEN_LEAD`
- **Referanse:** D-498, D-512, D-515, D-541, D-547; `config/program/components/ci.experience-ledger.json`, `config/continuity/single-owner.json`.
- **Hvem avgjør:** lead under D-497 (bekrefte at EV-11-skjema og -port bygges først, og føre eierskapet i indeksen). D-547 har gjort begge deler; lead kan lukke raden.

#### PCF-2-05 · Kjøretidsinventar (EV-1) mot programindeksen og per-organisasjon-inventar

- **Konflikt:** EV-1 Runtime Inventory, programindeksen med oppstartsannonsering (HF6 PG2) og HF3 sitt per-organisasjon-inventar kan bli tre kilder til «hva kjører».
- **Planer og §:** HF2 EV-1; HF6 §24.3 og PG2; HF3 (per-organisasjon-inventar); D-PROG-02 og D-PROG-03.
- **Kanonisk eier (§24.1):** HF6 for den maskinlesbare programindeksen (D-PROG-03); EV-1 er HF2 sin visning av den.
- **Komponenter og kontrakter:** `program.canonical-index` (built_unwired), `program.contract-compat` (planned, PG2), `ev.self-model`.
- **Midlertidig oppførsel:** `config/program/` er den ene maskinlesbare kilden; EV-1 blir en visning av den; ingen egen inventartabell bygges.
- **Status:** `DEFERRED`
- **Referanse:** D-498; `docs/runbooks/WPPGA_PROGRAM_INDEX.md`.
- **Hvem avgjør:** lead i PG2-pakken (`program.contract-compat`).

#### PCF-2-06 · Evolusjonssenter (EV-22) mot ett samlet kontrollsenter

- **Konflikt:** EV-22 (HF2), WP-CC (HF6), MC-11 og MC-12 (HF3) og JX-2 (HF5) kan hver bli sitt eget dashbord.
- **Planer og §:** HF2 EV-22; HF6 WP-CC; HF3 MC-11 og MC-12; HF5 JX-2.
- **Kanonisk eier (§24.1):** HF5 (JX-2) for kontrollsenteret; EV-22 er HF2 sin evolusjonsseksjon i det.
- **Komponenter og kontrakter:** `ua.control-center` (dormant), `jx.control-center` (planned).
- **Midlertidig oppførsel:** ett kontrollsenter i `apps/api/src/control-center/register.ts`; ingen nytt dashbord-system (forbudet NTB-02 i `config/continuity/single-owner.json`); sentrene er kun for eier og feiler lukket.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-475, D-512; `modules/core/test/wpjx0-single-owner.test.ts`, `packages/contracts/test/wpci0-ownership-guards.test.ts`; `docs/runbooks/WPB3_EVOLUTION_CENTERS.md`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder. Videre utbygging hører til JX-2 og MC-11.

#### PCF-2-07 · Automatikk i EV-9 (H1 og H2) mot modell-initiert autoritet

- **Konflikt:** EV-9 lar systemet handle automatisk på nivå H1 og H2. ADR-001 §2.3 punkt 1 og bekreftelsesregelen med TTL på fem minutter setter grensen; om system-initiert, deterministisk vedlikehold skal være en egen handlingsklasse, endrer det klasseregelen.
- **Planer og §:** HF2 EV-9; HF6 §24.2 trinn 4 og 5; ADR-001 §2.3 punkt 1.
- **Kanonisk eier (§24.1):** HF2 for autonomitrinnene; HF1 for eierens autonomi.
- **Komponenter og kontrakter:** `ev.evolution-gates`, `core.policy`, `core.tool-gateway`.
- **Midlertidig oppførsel:** forslag går via `ConfirmationStore`; automatikk bare for deterministiske, avgrensede vedlikeholdskroker fra fase 10 uten modellinitiativ; ingen ny handlingsklasse.
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-114 pkt 1; ADR-001 §2.3 punkt 1; D-397.
- **Hvem avgjør:** eieren, med en navngitt D-beslutning hvis en ny klasse skal innføres.

#### PCF-2-08 · Staging med produksjonslik databasekopi mot personvern og reglene 1 og 4

- **Konflikt:** HF2 §15 foreslår staging med en produksjonslik kopi av databasen. Det støter mot personvernreglene og mot regel 1 (ingen secrets) og regel 4 (alt minne merket med person, tenant, rom og kilde).
- **Planer og §:** HF2 §15; `CLAUDE.md` regel 1 og 4.
- **Kanonisk eier (§24.1):** HF2 for release og staging; HF3 for dataklasser og leverandørens datagrense.
- **Komponenter og kontrakter:** `core.db-foundation`, `ev.evolution-gates`.
- **Midlertidig oppførsel:** staging bruker syntetiske data; en kopi bare med redaksjon, uten personopplysninger og secrets, og med egen D-beslutning.
- **Status:** `OPEN_LEAD`
- **Referanse:** `docs/security/PROCESSING_INVENTORY.md`; D-497.
- **Hvem avgjør:** lead under D-497 (valg av stagingstrategi og canary-omfang); redaksjonskravet svekkes ikke uten en navngitt D-beslutning.

#### PCF-2-09 · Separat vert for Recovery Controller (EV-20) mot regel 9 og prosessgrensen

- **Konflikt:** EV-20 krever en minimal, separat vert for uavhengig gjenoppretting. Regel 9 (alt kjører i Docker på eierens PC) og `CANONICAL_SPEC` §1.2 (3-5 prosesser) tilsier én vert; reell uavhengighet krever ekstra maskinvare.
- **Planer og §:** HF2 EV-20; `CLAUDE.md` regel 9; `docs/CANONICAL_SPEC.md` §1.2.
- **Kanonisk eier (§24.1):** HF2 (styring og gjenoppretting).
- **Komponenter og kontrakter:** `ev.safety-constitution` (break-glass i `ops/break-glass`); ingen komponent for Recovery Controller.
- **Midlertidig oppførsel:** en egen container på samme vert gir delvis uavhengighet og er merket som delvis; ingen ny vert eller maskinvare anskaffes.
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-114 pkt 6; D-502; `docs/runbooks/EV0_BREAK_GLASS.md`.
- **Hvem avgjør:** eieren (maskinvare er betaling og fysisk handling).

#### PCF-2-10 · Gater erklært i miljøvariabel mot kravet om evidens før noe er ferdig

- **Konflikt:** `JARVIS_EV_VERIFIED_GATES` lar eieren erklære at EV-gater er verifisert via en miljøvariabel. D-PROG-08 og ADR-001 §2.4 krever en evidensreferanse for `VERIFIED` og PASS.
- **Planer og §:** HF2 (beredskap og gater); HF6 D-PROG-08 og PG3; ADR-001 §2.4.
- **Kanonisk eier (§24.1):** HF6 for programportene (PG3); HF2 for EV-gatene.
- **Komponenter og kontrakter:** `program.operational-gates` (built_unwired), `ev.evolution-gates`.
- **Midlertidig oppførsel:** variabelen leses som en erklæring (`apps/api/src/control-center/evolution.ts` sier selv at kravet er erklært, ikke verifisert) og gir ingen `VERIFIED`; ingen port står som PASS uten evidens.
- **Status:** `OPEN_LEAD`
- **Referanse:** ADR-001 §2.4; D-498; `apps/api/src/control-center/evolution.ts`.
- **Hvem avgjør:** lead under D-497 (bytte erklæringen mot evidensreferanser i en senere pakke).

#### PCF-2-11 · Leverandørregister for modeller (EV-12) mot organisasjonens AI-policy (MC-6b)

- **Konflikt:** EV-12 vil ha en tillatelsesliste og et leverandørregister for modeller, mens HF3 har organisasjonens AI-policy og repoet allerede har modellprofiler. Det blir to registre for samme funksjon.
- **Planer og §:** HF2 EV-12; HF3 MC-6b; UA-1.
- **Kanonisk eier (§24.1):** HF3 for leverandørens datagrense og organisasjonens AI-policy; modellprofilene er Core under HF1.
- **Komponenter og kontrakter:** `core.model-profiles` (active), `core.model-gateway`, `core.provider-adapters`.
- **Midlertidig oppførsel:** ett register (modellprofilene i Core); EV-12 og MC-6b blir visning og policy over det; ingen ny registertabell.
- **Status:** `DEFERRED`
- **Referanse:** D-419; `modules/model-gateway/src/capability-registry.ts`.
- **Hvem avgjør:** lead i MC-6b- og EV-12-pakkene.

#### PCF-2-12 · Etiketter for EV-18, EV-22 og EV-23 i repoet mot planens navn

- **Konflikt:** repoets matrise og beredskapskode har brukt andre navn enn planen for EV-18 (planens: Capability Discovery med evneregister), EV-22 (Governance Console) og EV-23 (Autonomy Rollout). EV-18 er rettet (D-519), men beredskapskoden bruker fortsatt etiketter for EV-22 og EV-23 som avviker fra planen.
- **Planer og §:** HF2 EV-18, EV-22 og EV-23; HF6 §24.1 (Capability Registry hører til HF2).
- **Kanonisk eier (§24.1):** HF2.
- **Komponenter og kontrakter:** `ev.capability-registry` (built_unwired); `modules/self-modification/src/evolution/readiness.ts`.
- **Midlertidig oppførsel:** etikettene er visning, ingen atferd avhenger av dem; planens navn gjelder ved motstrid.
- **Status:** `OPEN_LEAD`
- **Referanse:** D-519, D-475; `docs/CLOSURE_MATRIX_HF1_HF2.md`.
- **Hvem avgjør:** lead under D-497 (retting i neste pakke som berører `readiness.ts`).

### 5.3 HF3 (6 rader)

HF3 eier juridisk tenant, medlemskap, authority og leverandørens datagrense. Radene gjelder motstrid, ikke byggestatus: HF3-kode bygges dormant og bak flagg der planen selv gater aktivering (D-496 punkt 1).

#### PCF-3-01 · Kryss-juridisk overføring alltid med eksplisitt godkjenning mot regel 11 og D-41

- **Konflikt:** HF3 krever at en overføring av penger eller data mellom to juridiske enheter alltid er en eksplisitt klasse D-handling med signert godkjenning, også for suveren eier. Regel 11 og D-41 sier at eieren ikke skal ha kunstig godkjenningssperre på klasse D, og HF1 legger opp til eierautonomi.
- **Planer og §:** HF3 §10.3 (D-MC-07) og §3.3 (O-07); HF1; HF6 §24.2 trinn 3 og 5; `CLAUDE.md` regel 11.
- **Kanonisk eier (§24.1):** HF3 (juridisk tenant og kryss-organisasjon).
- **Komponenter og kontrakter:** `core.policy`, `mc.org-authority` (planned); `modules/policy/src/policy-gateway.ts`, `packages/contracts/src/authority-v2.ts`.
- **Midlertidig oppførsel:** streng standard i `enforce` (D-517): en lukket, kode-eid liste på seks handlingsnavn krever alltid signert v2-godkjenning på tvers av juridiske enheter, også for eier; D-41 er uendret for eierens egne tenanter; en ekstern tenant uten policy får klasse B, C og D nektet. Atferden ligger bak flagget `JARVIS_MC_AUTHORITY_V2` (AV som standard), og vakten er navnebasert (`PARTIAL`).
- **Status:** `OPEN_OWNER`
- **Referanse:** D-517, D-41; Q-112 pkt 1, Q-114 pkt 2; `docs/runbooks/WPMC7_AUTHORITY_V2.md`, `modules/policy/test/wpmc7-gate.test.ts`.
- **Hvem avgjør:** eieren (navngitt D-beslutning om regel 11 skal snevres for kryss-juridiske overføringer; å ta malen for en ekstern organisasjon i bruk er eierens handling, AU4).

#### PCF-3-02 · Plattformadministrator er ikke innholdsleser mot eierens delte tenantliste

- **Konflikt:** HF3 sier at plattformadministratoren (Platform Operator) ikke skal kunne lese en ekstern tenants innhold. Repoet har `owner_tenants` og `JARVIS_OWNER_EXTRA_TENANTS` (eierens tenanter og delte sveip) og en provisjonering som gjør eieren til `owner`; en ekstern tenant i den listen ville gitt plattformeieren innholdstilgang og suveren autoritet i en annen juridisk enhet.
- **Planer og §:** HF3 §1.3 og §16.2; HF4 (Empire etter medlemskap).
- **Kanonisk eier (§24.1):** HF3.
- **Komponenter og kontrakter:** `core.identity`, `core.security-events`; `mc.org-authority` (planned).
- **Midlertidig oppførsel:** oppstartsvakt som nekter å starte når en ekstern tenant står i `owner_tenants` (`external_tenant_in_owner_tenants_refusing_to_start`, bak flaggene `JARVIS_MC_MEMBERSHIP_V2` og `JARVIS_MC_AUTHORITY_V2`, AV som standard); organisasjon er en 1:1-profil på tenant; per-organisasjon-sveip og fan-out er utsatt til MC-9.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Merknad:** vakten er bygget og testet, men dormant; fan-out og alt utover vakten gjenstår (JARVIS-136), så raden kan ikke lukkes uten MC-9. Vakten slår bare inn når flaggene er PÅ og er sett i tester, ikke mot en ekte oppstart; i dag er det at ingen ekstern tenant finnes som beskytter.
- **Referanse:** D-507, D-517 (AU6), Q-54, Q-48, JARVIS-136; `apps/api/src/mc-membership.ts`, `apps/api/src/authority-v2-wiring.ts`, `apps/api/test/wpmc2-startup-wiring.test.ts`, `apps/api/test/wpmc7-startup-wiring.test.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse nå; lead vedlikeholder. Skjebnen til `JARVIS_OWNER_EXTRA_TENANTS` (Q-54, alternativ A gjelder) avtales når temaet blir aktuelt.

#### PCF-3-03 · Navngiving: organisasjon, tenant og økt (org ≡ tenant)

- **Konflikt:** HF3 bruker `org_id`, `org_sessions` og `organization_memberships`, mens repoet har `tenant_id`, `session_grants` og `person_tenants` (D-21). HF3 §0.2 forbyr selv parallelle strukturer for samme funksjon.
- **Planer og §:** HF3 §0.2, MC-1, MC-2 og MC-3; HF5 §3.1 (`PCF-5-09`); HF6 §4 (`PCF-6-06`).
- **Kanonisk eier (§24.1):** HF3.
- **Komponenter og kontrakter:** `core.identity`; `mc.org-authority` (planned), `mc.schema-classification` (planned).
- **Midlertidig oppførsel:** organisasjon = tenant: `organizations` er en 1:1-profil på `tenants`, `person_tenants` er utvidet til medlemskap v2 i stedet for en ny medlemskapstabell, og en org-sesjon er en rad i `session_grants` for nøyaktig én tenant; ingen ny `org_id`-kolonne.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-21, D-507, D-511; `modules/core/src/db/migrations/160_org_profile_membership_v2.sql`, `modules/core/src/db/migrations/161_org_profile_backfill.sql`, `modules/core/src/db/migrations/162_session_grant_org_binding.sql`; `docs/runbooks/WPMC2_ORG_SCHEMA.md`, `docs/runbooks/WPMC3_ORG_SESSIONS.md`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder. Samme sak som `PCF-5-09` for HF5.

#### PCF-3-04 · Eksterne signerte sjekkpunkter mot «ingen privatnøkkel i Jarvis»

- **Konflikt:** HF3 §12.2 krever eksterne, signerte sjekkpunkter for revisjonskjeden, med en nøkkel utenfor databaseadministratorenes rekkevidde. Break-glass-vakten fra EV-0 forbyr private nøkler i Jarvis sitt miljø og kildekode.
- **Planer og §:** HF3 §12.2 (MC-13); HF2 EV-0.
- **Kanonisk eier (§24.1):** HF3 (sikkerhetsplanet); nøkkelen skal ligge utenfor Jarvis.
- **Komponenter og kontrakter:** `core.security-events` (dormant, MC-13 del a), `mc.security-ledger` (planned), `ev.safety-constitution`.
- **Midlertidig oppførsel:** ingen signering inne i Jarvis; eksternt sjekkpunkt bygges som en port mot en ekstern signer (KMS, separat vert eller eierens enhet) med lagring av WORM-type; til da gjøres ingen påstand om en eksternt forankret revisjonskjede.
- **Status:** `DEFERRED`
- **Referanse:** D-514, D-64; `docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md` (MC-13 del b er en navngitt senere pakke).
- **Hvem avgjør:** lead i MC-13 del b; en ekte signer og et lager krever eierens konto og nøkkel når de velges.

#### PCF-3-05 · Miljøtopologi: hva NAS-en er (prod, staging eller dev)

- **Konflikt:** HF3 §6 krever atskilte dev-, staging- og prod-miljøer. Virkeligheten er én stack på NAS-en med standard miljønavn `dev` og ett secrets-prosjekt; hva NAS-en regnes som, hvor staging og CI bor og hvem som flytter secrets er uavklart.
- **Planer og §:** HF3 §6 (MC-5); HF2 §15.
- **Kanonisk eier (§24.1):** HF3 (secrets, miljø og plattformens sikkerhetsplan).
- **Komponenter og kontrakter:** ingen komponent i indeksen; platform-vaulten fra MC-5 del a er bygget og dormant.
- **Midlertidig oppførsel:** ingenting flyttes; `JARVIS_PLATFORM_VAULT` er AV; seed og runbook forutsetter at secrets-slug er lik plattformmiljøets navn; NAS-en regnes som det eneste miljøet til eieren har svart.
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-103 pkt 1 og 8, Q-114 pkt 6; D-508; `docs/runbooks/WPMC5A_PLATFORM_SECRETS.md`.
- **Hvem avgjør:** eieren (NAS og flytting av secrets er eierens handling).

#### PCF-3-06 · Prosess: planen var ikke adoptert, og regel 10 (faseporten)

- **Konflikt:** HF3 var ikke adoptert som styrende plan, og MC-fasene står ikke i `IMPLEMENTATION_PLAN`. ADR-001 (strengeste sikkerhetsregel vinner til en navngitt D-beslutning) og regel 10 (faseporten) tilsa at HF3-kode ikke ble bygget som styrende før eieren loggførte adopsjonen; HF3-regler (degradert modus, DR-mål) kunne dessuten svekke strengere eksisterende kode.
- **Planer og §:** HF3 (MC-fasene); ADR-001 §2.1 og §3; `CLAUDE.md` regel 10; HF6 §24.
- **Kanonisk eier (§24.1):** HF3 for sine domener; HF6 §24 for rekkefølgen mellom planene.
- **Komponenter og kontrakter:** `program.canonical-index`; `config/program/manifest.json`.
- **Midlertidig oppførsel:** D-523 gjør HF3 til governing under D-beslutningene og reglene 1-12; HF3-kode bygges dormant eller bak flagg AV der planen selv gater aktivering; ingen HF3-regel får svekke strengere eksisterende kode (§2.1). Spenningen mot regel 10 føres som `PCF-6-12`.
- **Status:** `RESOLVED_BY_ADOPTION`
- **Referanse:** D-523, D-496 punkt 1; ADR-001 addendum 1 §7.3 og §7.6.
- **Hvem avgjør:** avgjort (D-523).

### 5.4 HF4 (8 rader)

HF4 eier Empire-UX og gjenbrukbar ekspertintelligens (kunnskap er data, ikke authority). `modules/empire` og `modules/expertise` er rene biblioteker uten komponent-id i indeksen (de står som `dir_uncovered` i programindeksen).

#### PCF-4-01 · Beslutnings-id-ene D-MC-24 til D-MC-29 brukt i både HF3 og HF4

- **Konflikt:** HF3 og HF4 binder `D-MC-24` til `D-MC-29` til helt ulikt innhold, begge i endelige utgaver. Repoets `D-nnn` er den eneste styringsiden (`schema.ts` godtar bare `D-nnn` som `decision_ref`).
- **Planer og §:** HF3 §22.1; HF4 §23; D-PROG-11.
- **Kanonisk eier (§24.1):** ingen plan: repoets D-logg avgjør (D-523 punkt d).
- **Komponenter og kontrakter:** `program.canonical-index` (skjemaregelen i `packages/contracts/src/program/schema.ts`).
- **Midlertidig oppførsel:** plan-interne id-er er referanser; ved bruk oppgis alltid planen («`D-MC-26` i HF3», «`D-MC-26` i HF4»); alias-tabeller føres av pakken som trenger dem; ingen plan-id blir en `D-nnn`.
- **Status:** `RESOLVED_BY_ADOPTION`
- **Referanse:** D-523 punkt d; `packages/contracts/src/program/schema.ts`; `docs/runbooks/WPCI0_INTERFACE_AUDIT.md` §9 (eksempel på en alias-tabell).
- **Hvem avgjør:** avgjort (D-523).

#### PCF-4-02 · Forskningssvermen i HF4 (kalt EV-3) mot EV-3 som radar i HF2

- **Konflikt:** HF4 forutsetter en forskningssverm som den kaller EV-3 (varig jobb, kildemanifest, hardt budsjett, grenser for agenter og dybde); i HF2 er EV-3 radaren, og repoet lagrer ikke innhold fra radaren.
- **Planer og §:** HF4 EX-3; HF2 EV-3; HF6 §24.1.
- **Kanonisk eier (§24.1):** HF4 for forskningsorkestratoren og ekspertkunnskapen; EV-3 beholder den ubetrodde ingest- og forskningssonen (HF2).
- **Komponenter og kontrakter:** `ev.evolution-gates` (radar), `ex.expert-registry` og `ex.router` (planned, ingen kode).
- **Midlertidig oppførsel:** orkestratoren bygges, når den bygges, på `WorkflowAdapter` og `ModelGateway` (ingen nytt agentrammeverk, regel 3); radaren lagrer fortsatt ikke innhold; kontrakten (D-EX-11) registreres og HF2-eieren bekrefter den før EX3.
- **Status:** `DEFERRED`
- **Referanse:** D-505, Q-100 pkt 8; `CLAUDE.md` regel 3 og 12.
- **Hvem avgjør:** lead i EX3-pakken.

#### PCF-4-03 · Empire-aggregering (MC-E3) mot porteføljeaggregering (MC-12)

- **Konflikt:** begge planene beskriver en motor for aggregering på tvers av selskaper; HF3 MC-12 tillater bare godkjent KPI-aggregering (D-MC-06).
- **Planer og §:** HF4 MC-E3 (D-MC-29); HF3 MC-12 (D-MC-06).
- **Kanonisk eier (§24.1):** HF3 for aggregeringsmotoren (kryss-organisasjon); HF4 for Empire-UX og cache-reglene.
- **Komponenter og kontrakter:** `modules/empire` (aggregat-cache-regelen er en ren funksjon, D-491); `mc.org-authority` (planned).
- **Midlertidig oppførsel:** ingen aggregering på tvers av juridiske enheter bygges; MC-12 eier motoren og MC-E3 er UX og cache-regel.
- **Status:** `DEFERRED`
- **Referanse:** D-491; `docs/runbooks/WPMCE0_EMPIRE_CORE.md`.
- **Hvem avgjør:** lead i MC-E3- og MC-12-pakkene.

#### PCF-4-04 · Lagring av sikkerhetsnivå (tier): kolonne på organisasjonen mot egen tier-tabell

- **Konflikt:** HF3 har en nullable tier-kolonne på organisasjonen; HF4 definerer en egen tabell for tier per enhet; HF3 sin vaultpolicy per tier forutsetter HF4 sin taksonomi.
- **Planer og §:** HF3 MC-2 og D-MC-09; HF4 §19 (MC-E1).
- **Kanonisk eier (§24.1):** HF4 for tier-taksonomien; HF3 for vaultpolicyen som bruker den.
- **Komponenter og kontrakter:** `modules/empire` (tier-gulv); kolonnen `organizations.security_tier` (migrasjon 160, nullable, ingen verdier).
- **Midlertidig oppførsel:** tier lagres én gang, autoritativt, i HF4-tabellen (MC-E1); kolonnen på organisasjonen er Company Lock sin (`standard`/`elevated`/`high`, migrasjon 168) og avledes ikke av tier-tabellen ennå; MC-E1-definisjonen kommer før vaultpolicy per tier.
- **Status:** `DEFERRED`
- **Referanse:** D-491 (designvalget), D-507; `docs/runbooks/WPMC2_ORG_SCHEMA.md`.
- **Hvem avgjør:** lead i MC-E1-pakken.

#### PCF-4-05 · Autonom innhenting, bygging og publisering av ekspertversjoner

- **Konflikt:** HF4 EX-3 til EX-5 lar systemet hente, bygge og publisere nye ekspertversjoner. ADR-001 §2.3 punkt 2 (ingen autonom selvmodifikasjon) og D-397 (frys) står mot, og konstitusjonen er usignert.
- **Planer og §:** HF4 EX-3 til EX-5; ADR-001 §2.3 punkt 2; HF6 §24.2 trinn 4.
- **Kanonisk eier (§24.1):** HF4 for ekspertkunnskap (data, ikke authority); HF2 for endringsstyring og aktivering.
- **Komponenter og kontrakter:** `ex.expert-registry` og `ex.router` (planned); `modules/expertise/src/publication-gate.ts` (ren kvalifikasjonsport som ikke publiserer noe); `ev.self-modification` (frozen).
- **Midlertidig oppførsel:** all publisering krever eierens godkjenning (klasse B eller C) til konstitusjonen er signert; kunnskapsendring føres som hendelse i endringsregisteret; porten publiserer ingenting.
- **Status:** `OPEN_OWNER`
- **Referanse:** D-505, D-397; Q-100 pkt 1, Q-114 pkt 3.
- **Hvem avgjør:** eieren (navngitt D-beslutning hvis publisering skal kunne skje uten eierens godkjenning).

#### PCF-4-06 · `JARVIS_OWNER_EXTRA_TENANTS` mot Empire etter medlemskap

- **Konflikt:** miljølisten gjør eieren suveren i ekstra tenanter, mens HF3 (D-MC-26) og HF4 utleder Empire fra medlemskap, aldri fra en miljøvariabel.
- **Planer og §:** HF3 D-MC-26; HF4 MC-E1 og MC-E2.
- **Kanonisk eier (§24.1):** HF3 (medlemskap og juridisk tenant).
- **Komponenter og kontrakter:** `core.identity`; `modules/empire`.
- **Midlertidig oppførsel:** variabelen er legacy og dormant; Empire utleder aldri fra miljøvariabel; oppstartsvakten (D-517 AU6) nekter å starte når en ekstern tenant står i listen.
- **Status:** `DEFERRED`
- **Referanse:** Q-54 (alternativ A gjelder), Q-48, D-507, D-517, JARVIS-136.
- **Hvem avgjør:** lead i MC-9 (per-organisasjon-fan-out); Q-54 avtales når temaet blir aktuelt.

#### PCF-4-07 · Domenepakker (HF6, CI-11) mot ekspertpakker (HF4)

- **Konflikt:** HF6 CI-11 beskriver domenepakker, mens HF4 har ekspertpakker for samme formål: kuraterte, versjonerte kunnskapspakker.
- **Planer og §:** HF6 CI-11; HF4 EX-0.
- **Kanonisk eier (§24.1):** HF4 (EX eier ekspertskjemaene, proveniens og rettigheter).
- **Komponenter og kontrakter:** `modules/expertise` (ren kode for pakkeskjema og publiseringsport, D-505); ingen CI-11-komponent finnes i indeksen.
- **Midlertidig oppførsel:** ett pakkeskjema (EX eier); CI-11 får aldri et eget pakkeformat; CI-7 og CI-11 blir aldri READY i fasevakten (`ciPhaseReadiness`).
- **Status:** `DEFERRED`
- **Referanse:** D-505, D-515, Q-100 pkt 8; `packages/contracts/src/learning-phases.ts`.
- **Hvem avgjør:** lead i CI-11-pakken.

#### PCF-4-08 · Registerdisiplin: én eier per funksjon (ekspertregisteret som sjette register)

- **Konflikt:** planen krever én eier per funksjon. Repoet har allerede fem registre (kapabilitetstabellen `capabilities`, verktøymanifestet med flatetilganger, connector-registeret, modellprofilene og evneregisteret fra EV-18); ekspertregisteret blir et sjette og må ikke kopiere noen av dem.
- **Planer og §:** HF4 §02 (anti-duplisering) og EX-0; HF2 EV-18; D-PROG-02.
- **Kanonisk eier (§24.1):** HF4 for kunnskapspakker; de fem andre registrene beholder sine eiere.
- **Komponenter og kontrakter:** `core.tool-gateway`, `core.connector-registry`, `core.model-profiles`, `ev.capability-registry`; `modules/expertise`.
- **Midlertidig oppførsel:** verktøykrav i ekspertpakker er deklarative `(tool_id, action)`-par som valideres mot en lesbar katalogport; de kopierer aldri katalogen og gir aldri en rettighet; publiseringsporten er ren.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-505, D-519; `modules/expertise/src/tool-requirements.ts`, `modules/expertise/src/publication-gate.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder.

### 5.5 HF5 (10 rader)

HF5 eier kontinuitet, forpliktelser og påminnelser, samtale- og CRM-integrasjon, kontrollsenter og virkning og arbeidsflate. Radnumrene følger HF5 sin egen PC-nummerering (D-512 punkt 7), ikke HF3 sin.

#### PCF-5-01 · Forberedelse uten aktivering (HF5 §0) mot byggeordre én for én og sovende bygg

- **Konflikt:** HF5 §0 begrenser arbeidet før aktivering til dokumentasjon, grensesnitts- og testkrav (D-JX-01). Eierens mandat (D-406: planene bygges én og én som skrevet) og D-450-presedensen (bygg sovende) tilsier at kode bygges likevel.
- **Planer og §:** HF5 §0 (D-JX-01); D-406; D-450.
- **Kanonisk eier (§24.1):** HF5 for kontinuitetsprogrammet; aktiveringen styres av porter fra HF1 og HF6.
- **Komponenter og kontrakter:** `jx.continuity-audit` (built_unwired); de øvrige `jx.*` er planned.
- **Midlertidig oppførsel:** JX bygges dormant (flagg AV, ingen aktivering); første pakke (JX-0) er ren data og verktøy uten kjøretidskode, DB eller flagg; aktiveringsvakten svarer alltid «ikke aktiver».
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-512, D-497, D-450; Q-107 pkt 1; `config/continuity/activation.json`, `ops/acceptance/jx-activation.mjs`, `modules/core/test/wpjx0-activation-guard.test.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse om selve byggingen; aktivering pr. fase krever en navngitt D-beslutning fra eieren (Q-107 pkt 1).

#### PCF-5-02 · Aktivering etter HF1-DoD mot DoD-punkter utenfor rekkevidde

- **Konflikt:** D-JX-01 setter aktivering etter HF1 DoD, men flere DoD-punkter (7, 8, 10 og 12 i analysen) er utenfor rekkevidde så lenge step-up, read-only og frys står. JX kunne dermed i praksis aldri aktiveres.
- **Planer og §:** HF5 D-JX-01; HF1 DoD.
- **Kanonisk eier (§24.1):** HF5 for aktiveringsrekkefølgen; HF1 for DoD-punktene.
- **Komponenter og kontrakter:** `jx.continuity-audit`, `program.operational-gates` (G01-G17 og ORL).
- **Midlertidig oppførsel:** aktivering knyttes pr. JX-fase til navngitte porter (G01-G17, ORL) og HF1-DoD-punkter i `activation.json` (JX1 først); `jxActivationVerdict` svarer aldri «aktiver».
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-512; Q-107 pkt 1; `config/continuity/activation.json`, `ops/acceptance/jx-activation.mjs`, `modules/core/test/wpjx0-activation-guard.test.ts`.
- **Hvem avgjør:** som `PCF-5-01`: ingen åpen avgjørelse om koblingen; selve aktiveringen er eierens navngitte D-beslutning pr. fase.

#### PCF-5-03 · Regelen om én påminnelses- og oppgavemotor (D-71) mot separat forpliktelsessannhet (JX-3)

- **Konflikt:** UA-3-regelen (D-71) forbyr en andre oppgave- og påminnelsesmotor, mens HF5 JX-3 (D-JX-04) beskriver en egen sannhetskilde for forpliktelser.
- **Planer og §:** HF5 §1 og JX-3 (D-JX-04); D-71.
- **Kanonisk eier (§24.1):** HF5 (JX eier forpliktelsessannheten).
- **Komponenter og kontrakter:** `jx.commitments` (built_unwired); `modules/commitments`; `config/continuity/single-owner.json`; `modules/business/src/open-loop-service.ts`.
- **Midlertidig oppførsel:** forpliktelsesmotoren (JX3a) eier tilstanden i en egen tabellfamilie (migrasjon 220, bygget ukoblet); `business_followups`, `business_open_loops`, `comms_meeting_commitments` og den gamle `commitments`-tabellen blir kilder og projeksjoner, og kildene kobles i del a2; D-71 er presisert i D-512; motoren blir eneste kandidatkilde for V2-push.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Merknad:** eierskapet er avgjort og vaktet (`modules/core/test/wpjx0-single-owner.test.ts`), lagringen er valgt (D-541) og første del bygget (D-592). Kildene er ikke koblet.
- **Referanse:** D-512, D-71, D-541, D-592; Q-107 pkt 2; `modules/core/src/db/migrations/220_commitment_core.sql`, `modules/commitments/test/wpjx3a-schema-db.test.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder.

#### PCF-5-04 · Kontrollsentre kun for eier mot flerbrukerflater (JX-2)

- **Konflikt:** kontrollsentrene er kun for eier og feiler lukket, mens JX-2 beskriver en egen flate med egne credentials for en ekstern bruker.
- **Planer og §:** HF5 JX-2 (§6); HF3 (organisasjonsautoritet).
- **Kanonisk eier (§24.1):** HF3 for hvem som har autoritet i en organisasjon; HF5 for flaten.
- **Komponenter og kontrakter:** `ua.control-center` (dormant), `jx.control-center` (planned).
- **Midlertidig oppførsel:** ingen ikke-eier-flater; eier-predikatet i kontrollsenterets registrering feiler lukket; flerbrukerflater venter på organisasjonsautoritet (HF3).
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-512 (designgrense, ingen ny beslutning), D-475; `apps/api/src/control-center/register.ts`, `apps/api/test/remediation-2-control-plane-auth.test.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder. Generalisering krever HF3-autoritet først.

#### PCF-5-05 · Opptak og transkripsjon av tredjepart mot personvernporten (UA-7 §5)

- **Konflikt:** personvernvurderingen for kommunikasjon (UA-7, §5-porten) sier at opptak og transkripsjon av tredjepart ikke får bygges før porten er passert, mens JX-5 beskriver transkript og opptak.
- **Planer og §:** HF5 JX-5 (§10); `docs/UA7_COMMUNICATIONS_DPIA.md` §5.
- **Kanonisk eier (§24.1):** HF5 for domenet; den juridiske grensen settes utenfra (§24.2 trinn 1).
- **Komponenter og kontrakter:** `ua.comms` (dormant), `jx.crm-calls` (planned).
- **Midlertidig oppførsel:** «får ikke bygges» tolkes som «får ikke aktiveres»: domene og transkriptreferanser bygges dormant, opptak og transkripsjon forblir AV; ingen opptakskode finnes ennå; aktivering krever gjennomgang av jurist (§5-porten).
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Merknad:** standarden er konfigurasjon og aktiveringsvakt (fasen JX5 i `activation.json` sier at opptak og transkripsjon forblir AV, og vakten svarer aldri «aktiver»), ikke en kjøretidsvakt, fordi ingen opptakskode finnes.
- **Referanse:** D-512; `config/continuity/activation.json`, `modules/core/test/wpjx0-activation-guard.test.ts`, `docs/UA7_COMMUNICATIONS_DPIA.md`.
- **Hvem avgjør:** ingen åpen avgjørelse nå; jus-gjennomgangen er en ekstern handling ved aktivering.

#### PCF-5-06 · Versjonsbro mellom planene

- **Konflikt:** HF5 viser til eldre versjoner av andre planer (og til et dokument som ikke er levert), mens HF2 v1.2 overstyrer; kontrollsenteret EV-22 har dessuten ulike navn i HF5 og i HF2 v1.2.
- **Planer og §:** HF5 (versjonshenvisningene); HF2 v1.2; HF6 §2 og §24.
- **Kanonisk eier (§24.1):** HF6 §2 og §24 for versjonsbroen.
- **Komponenter og kontrakter:** `config/program/manifest.json` (planene med versjon og status).
- **Midlertidig oppførsel:** D-523 og ADR-001 addendum 1 §7.2 lister versjonene og fingeravtrykkene; ved motstrid mellom versjoner gjelder den nyeste versjonen av planen som eier domenet; navnemotsigelsen for EV-22 følger `PCF-2-12`.
- **Status:** `RESOLVED_BY_ADOPTION`
- **Referanse:** D-523, D-512; ADR-001 addendum 1 §7.2.
- **Hvem avgjør:** avgjort (D-523).

#### PCF-5-07 · Ordkollisjon «PC worker»

- **Konflikt:** «PC worker» betyr arkitekt-loopen i `ops/claude-worker` (frosset) i repoet, men en GPU-node i JX-1.
- **Planer og §:** HF5 JX-1 (JX1-02).
- **Kanonisk eier (§24.1):** HF5.
- **Komponenter og kontrakter:** `jx.resilience` (planned); `ops/claude-worker`.
- **Midlertidig oppførsel:** JX-1-noden heter `gpu-node`; ingen kodejobber og ingen selvendring på noden før D-32 er `VERIFIED`, kun ikke-selvmodifiserende GPU-jobber.
- **Status:** `OPEN_LEAD`
- **Merknad:** åpent er navnet på flagget (`JARVIS_PC_WORKER` i planen mot `gpu-node`); det må avgjøres før JX1b bygger flagget.
- **Referanse:** D-512, D-397, D-32.
- **Hvem avgjør:** lead under D-497, før JX1b.

#### PCF-5-08 · RPO- og RTO-mål for gjenoppretting

- **Konflikt:** JX-1 krever målt gjenoppretting, men målene er uavklart: Q-62 (alternativ A: RPO høyst 25 timer og RTO høyst 60 minutter) står mot `CANONICAL_SPEC` Tier 1 (RPO høyst 2 timer, RTO høyst 4 timer). Målene er strengere i hver sin dimensjon: Tier 1 har det strengeste RPO-målet og Q-62 alternativ A det strengeste RTO-målet, så ingen av de to tekstene kan velges uten at en dimensjon blir svakere.
- **Planer og §:** HF5 JX-1; `docs/CANONICAL_SPEC.md` (Tier 1); Q-62.
- **Kanonisk eier (§24.1):** ingen plan: målet er eierens valg; HF5 måler.
- **Komponenter og kontrakter:** `jx.resilience` (planned); `jx.continuity-audit` (NAS-baselinen J00-J10 måler og påstår intet mål).
- **Midlertidig oppførsel:** den strengeste verdien per dimensjon er arbeidsmål (RPO høyst 2 timer fra Tier 1, RTO høyst 60 minutter fra Q-62 alternativ A); intet mål er påvist oppnådd (`NOT VERIFIED`); JX-0 måler (J08) uten å påstå et mål; O08 står `UNKNOWN` til målet er satt.
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-62, Q-107 pkt 4, Q-114 pkt 6; D-512.
- **Hvem avgjør:** eieren (valg av mål; restore-drill på NAS er eierens handling).

#### PCF-5-09 · Terminologi: `org_id` mot `tenant_id` og `memory_space_id`

- **Konflikt:** HF5 §3.1 bruker `org_id`, mens repoet bruker `tenant_id` og `memory_space_id`; HF3 MC-1 er den som definerer begrepene. Nye tabeller risikerer omarbeid hvis de bygges på feil navn.
- **Planer og §:** HF5 §3.1; HF3 MC-1.
- **Kanonisk eier (§24.1):** HF3.
- **Komponenter og kontrakter:** `jx.commitments` (built_unwired; tabellene i migrasjon 220, de øvrige `jx.*` har ingen tabeller); `mc.schema-classification` (planned); sjekken `check:schema-classes`.
- **Midlertidig oppførsel:** org ≡ tenant (samme sak som `PCF-3-03`); JX-tabeller bruker `tenant_id` og `memory_space_id`, ingen ny `org_id`-kolonne; kontrakten `ScopeRef` avviser `org_id`.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Merknad:** forpliktelsestabellene (migrasjon 220, klassifisert `ORG_OWNED`) er de første JX-tabellene og følger regelen. Det finnes ingen egen vakt mot en `org_id`-kolonne i JX-tabeller; regelen er festet i D-512 og i nabokontraktene.
- **Referanse:** D-512, D-507, D-500, D-592; `modules/core/src/db/migrations/220_commitment_core.sql`, `modules/commitments/test/wpjx3a-schema-db.test.ts`, `packages/contracts/test/wpci0-building-blocks.test.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder. Samme sak som `PCF-3-03`.

#### PCF-5-10 · Flagg for telefoni: ett flagg i koden mot planlagte flagg for innkommende og kø

- **Konflikt:** kontinuitetsregisteret fra JX-0 førte de planlagte flaggene `JARVIS_CALLS_INBOUND` og `JARVIS_CALLS_QUEUE` for JX-5, men WP-JX5a bygde ett felles flagg, `JARVIS_TELEPHONY`, og erstattet de to i registrene. Ingen navngitt beslutning velger mellom ett flagg og egne flagg for innkommende og kø.
- **Planer og §:** HF5 JX-5.
- **Kanonisk eier (§24.1):** HF5.
- **Komponenter og kontrakter:** `jx.telephony` (dormant), `jx.crm-calls` (built_unwired); `config/continuity/activation.json` og `config/continuity/jx-matrix/JX5.json`.
- **Midlertidig oppførsel:** `JARVIS_TELEPHONY` (av som standard) er det eneste implementerte flagget; den innkommende webhooken finnes bare med valgt leverandør, og utgående krever dessuten `comms`-flaggene; det bygges ingen ekstra flagg i stillhet.
- **Status:** `OPEN_LEAD`
- **Referanse:** D-621, D-512; `config/continuity/activation.json`, `config/continuity/jx-matrix/JX5.json`, `docs/runbooks/WPJX5A_TELEPHONY.md`, `modules/telephony/src/config.ts`.
- **Hvem avgjør:** lead under D-497, før JX5c (ekte leverandør).

### 5.6 HF6 (13 rader)

HF6 er konfliktreglene (§24) og læringslaget (CI-0 til CI-11) i ett. Radnumrene 1-12 følger HF6 sin konfliktliste (E1 punkt 1-12 i analysen); `PCF-6-13` ble funnet under byggingen av CI-1.

#### PCF-6-01 · Forrang for eierens autonomi (§24.2 trinn 5) mot ADR-001 §2.1

- **Konflikt:** HF6 §24.2 trinn 5 og D-PROG-05 lar HF1 vinne for eierens autonomi. ADR-001 §2.1 (strengeste sikkerhetsregel vinner til eieren navngir regelen), reglene 2 og 8 og ADR-001 §2.3 punkt 1 (modellflaten er lesende) sier det motsatte inntil en D-beslutning navngir hva som viker.
- **Planer og §:** HF6 §24.2 trinn 5 og D-PROG-05; ADR-001 §2.1 og §2.3 punkt 1; `CLAUDE.md` regel 2 og 8.
- **Kanonisk eier (§24.1):** HF1 for eierens autonomi etter planen; repoets regler gjelder uendret.
- **Komponenter og kontrakter:** `core.policy`, `core.owner-controls`; `program.canonical-index`.
- **Midlertidig oppførsel:** ADR-001 §2.1 gjelder; trinn 5 anvendes aldri mot reglene 1-12; HF6-rekkefølgen gjelder først når eieren navngir regelen som viker (X-01).
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-86 pkt 2, Q-114 pkt 1; ADR-001 addendum 1 §7.5; D-496 punkt 3, D-523.
- **Hvem avgjør:** eieren, med en navngitt D-beslutning; samme sak som `PCF-1-01`.

#### PCF-6-02 · Maskinlesbar CANONICAL_SPEC-indeks mot prosa-spesifikasjonen

- **Konflikt:** HF6 §24.3 og D-PROG-03 sier at `CANONICAL_SPEC` skal være en maskinlesbar governing indeks. I repoet er `docs/CANONICAL_SPEC.md` prosa, og programindeksen i `config/program/` er ikke erklært som `CANONICAL_SPEC`.
- **Planer og §:** HF6 §24.3 og D-PROG-03; `docs/CANONICAL_SPEC.md`; ADR-001 §2.2.
- **Kanonisk eier (§24.1):** HF6 (PG1).
- **Komponenter og kontrakter:** `program.canonical-index` (built_unwired; `guard.mode` er `report`).
- **Midlertidig oppførsel:** `config/program/` er programindeksen for komponenter, eierskap og kontrakter, men erklæres ikke som `CANONICAL_SPEC`; prosa-spesifikasjonen står uendret; indeksen håndheves ikke (`guard.mode=report`). Ingen prosa-krav i `CANONICAL_SPEC` (heller ikke sikkerhetskravene som gjelder via ADR-001 §2.1) faller bort ved en slik erklæring uten en navngitt D-beslutning.
- **Status:** `OPEN_LEAD`
- **Referanse:** D-498, D-523, Q-115; `docs/runbooks/WPPGA_PROGRAM_INDEX.md`.
- **Hvem avgjør:** lead under D-497 (en erklæring med ADR-tillegg, tidligst når indeksen er ført og `enforce` vurderes).

#### PCF-6-03 · «HF1-HF6 er governing» (D-PROG-11) mot D-406 og ADR-001

- **Konflikt:** D-PROG-11 erklærer HF1-HF6 som governing, mens D-406 bare navnga HF2 (og bygging én og én), og ADR-001 hadde HF1 som `ACKNOWLEDGED_NOT_ADOPTED` og HF6 som `MISSING_GOVERNING_INPUT`.
- **Planer og §:** HF6 D-PROG-11, §2 og §24; D-406; ADR-001 §3.
- **Kanonisk eier (§24.1):** HF6 §24 for konfliktregelen; adopsjonen er eierens.
- **Komponenter og kontrakter:** `config/program/manifest.json`.
- **Midlertidig oppførsel (løst):** D-523 adopterer alle seks med eksakte versjoner og SHA-256 (ADR-001 addendum 1 §7.2) uten regelerstatning; D-406-mandatet (én og én) styrer fortsatt byggerekkefølgen.
- **Status:** `RESOLVED_BY_ADOPTION`
- **Referanse:** D-523, D-406, D-496; ADR-001 addendum 1 §7.2 og §7.4.
- **Hvem avgjør:** avgjort (D-523).

#### PCF-6-04 · Identiteten til EV-18 (Capability Registry) mot «Connector-fabrikk» i repoet

- **Konflikt:** planene (HF2 og HF6) kaller EV-18 et register for oppdagede og lærte evner; repoets matrise og beredskapskode kalte den Connector-fabrikken. HF6 CI-3 kan ikke kobles før registeret finnes.
- **Planer og §:** HF2 EV-18; HF6 CI-3 og §24.1.
- **Kanonisk eier (§24.1):** HF2.
- **Komponenter og kontrakter:** `ev.capability-registry` (built_unwired); `core.connector-sdk` (Connector-fabrikken, UA kap. 10); `ci.skill-learning` (planned).
- **Midlertidig oppførsel:** registeret er bygget som eget bibliotek med livssyklus, hash-kjedet logg og en lese-flate for læringsprojeksjonen; Connector-fabrikken er et eget UA-spor; etiketten for EV-18 er rettet i matrisen og i `readiness.ts`.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-519, D-472; `modules/capability-registry`, `docs/runbooks/WPEV18_CAPABILITY_REGISTRY.md`, `modules/self-modification/src/evolution/readiness.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder. Etikettene for EV-22 og EV-23 følger `PCF-2-12`.

#### PCF-6-05 · Eierskap til hendelsestransport (EventEnvelope v2)

- **Konflikt:** §24.1 gir transporten til UA/Core og forbyr parallell transport, men repoet hadde ingen generell transport (bare tabellen `events` og en konvolutt brukt av to filer), og ingen pakke eide den.
- **Planer og §:** HF6 D-CI-02 og §24.1; HF1 UA-10 (egen signalbuss).
- **Kanonisk eier (§24.1):** UA/Core under HF1.
- **Komponenter og kontrakter:** `core.event-transport` (built_unwired), `core.event-contracts`, `dx.correlation` (built_unwired).
- **Midlertidig oppførsel:** Core eier transporten: EventEnvelope v2, type-register og transaksjonell utboks på ren Postgres; HF6-projektorer poller kildetabeller til produsentene er koblet til (DX1b).
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-504; `packages/contracts/src/event-v2.ts`, `modules/core/src/services/event-outbox.ts`, `docs/runbooks/WPDX1_EVENT_ENVELOPE_OUTBOX.md`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder. Kobling av produsenter hører til DX1b.

#### PCF-6-06 · Læringsdata som arver HF3-grenser før HF3 var bygget

- **Konflikt:** HF6 sier at all læringsdata arver HF3 sin organisasjons- og romisolasjon (RLS), men HF3 var ikke bygget, og `org_id` kolliderer med repoets tenant-begreper.
- **Planer og §:** HF6 §4; HF3 MC-2 og MC-8.
- **Kanonisk eier (§24.1):** HF3 (juridisk tenant og dataklasser).
- **Komponenter og kontrakter:** `ci.contracts` (built_unwired), `mc.schema-classification` (planned).
- **Midlertidig oppførsel:** org ≡ tenant og `space_id` = `memory_space_id`; læringshendelsene bærer scope fra konvolutten (`tenant_id` og `memory_space_id`), aldri fra nyttelasten; HF3-feltene kommer senere som expand-migrasjoner.
- **Status:** `IMPLEMENTED_SAFE_DEFAULT`
- **Referanse:** D-515, D-507; `packages/contracts/src/learning-events.ts`, `packages/contracts/test/wpci0-building-blocks.test.ts`, `packages/contracts/test/wpci0-ownership-guards.test.ts`.
- **Hvem avgjør:** ingen åpen avgjørelse; lead vedlikeholder.

#### PCF-6-07 · Oppbevaring av evidens og diagnostikk (§25.7) mot operasjonell retensjon

- **Konflikt:** HF6 §25.7 krever full oppbevaring av feil, sikkerhets-, finans- og lignende hendelser innen et policyvindu. Repoet har korte vinduer for situasjonslogg og roterende loggfiler, og en oppbevaringspolicy for audit, hendelser og kost som er en eierbeslutning.
- **Planer og §:** HF6 §25.7; `docs/security/PROCESSING_INVENTORY.md`.
- **Kanonisk eier (§24.1):** HF6 for læringsevidens og diagnostikk; retensjon av personopplysninger er eierens.
- **Komponenter og kontrakter:** `core.ledgers`, `dx.logging` og `dx.diagnostic-index` (planned); `modules/core/src/services/operational-retention.ts`.
- **Midlertidig oppførsel:** dagens vinduer står; ingen ny retensjon for evidens eller diagnostikk innføres, og ingenting slettes ekstra.
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-99 pkt 1, Q-109 pkt 4, Q-114 pkt 6; D-504, D-515.
- **Hvem avgjør:** eieren (retensjonsvinduer er et personvernvalg).

#### PCF-6-08 · Domain Mastery (§13): trading og autorisert sikkerhetsarbeid

- **Konflikt:** §13 støter mot D-64 og D-41 (leverandør- og kjernevalg), regel 8 og ADR-001 §2.3 punkt 1 og 3 (ingen skriving eller vilkårlig kommandokjøring fra en modell) og D-378 (finans er hemmelig klassifisert, bare lokal modell). D-32 og EV-6 er ikke verifisert, og trading og offensivt sikkerhetsarbeid berører jus og kontoer.
- **Planer og §:** HF6 §13; D-64, D-41; ADR-001 §2.3 punkt 1 og 3; D-378.
- **Kanonisk eier (§24.1):** HF6 for kunnskaps- og øvelseslaget; HF3 for sikkerhetsgrensene; leverandørvalg følger regel 12.
- **Komponenter og kontrakter:** `ci.practice` (planned), `ua.finance` (dormant).
- **Midlertidig oppførsel:** trading bare som simulering (papir eller replay) uten kontoer, dormant; sikkerhetsarbeid bare i lab, ingen kjøring uten signert scope-kontrakt og verifisert isolasjon; ingen leverandør velges (Core-vs-Adapter-porten først; `CORE_DEPENDENCY_DECISION_REQUIRED=true` hvis en leverandør blir domenekjerne); live er `HARD_EXTERNAL_BLOCKER`.
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-114 pkt 5; D-64, D-41, D-378.
- **Hvem avgjør:** eieren (navngitt D-beslutning; leverandør- eller kjernevalg, kontoer og jus).

#### PCF-6-09 · Live læringsdrevet atferd (CI-7) mot «ingen autonom selvmodifikasjon»

- **Konflikt:** CI-7 lar læring påvirke atferd i drift. ADR-001 §2.3 punkt 2 og D-397 forbyr autonom selvmodifikasjon.
- **Planer og §:** HF6 CI-7; ADR-001 §2.3 punkt 2.
- **Kanonisk eier (§24.1):** HF6 for læringsevidensen; aktivering ligger hos HF2, HF3 og HF1.
- **Komponenter og kontrakter:** `ci.contracts` (fasevakten), `ci.skill-learning` (planned), `ev.self-modification` (frozen).
- **Midlertidig oppførsel:** bare data- og kontekstnivå (ikke kode, prompt eller policy), og først etter eierens D-beslutning; fasevakten `ciPhaseReadiness` svarer aldri «aktiver», og CI-7 og CI-11 blir aldri READY.
- **Status:** `OPEN_OWNER`
- **Referanse:** D-515, D-397; Q-109 pkt 6, Q-114 pkt 3; `packages/contracts/src/learning-phases.ts`.
- **Hvem avgjør:** eieren (navngitt D-beslutning om modellflaten for CI-7 og om live læring).

#### PCF-6-10 · Skjult holdout, utvalgsstørrelse og usikkerhet (§10, §14) mot EV-4 uten holdout

- **Konflikt:** HF6 krever et skjult holdout-sett, utvalgsstørrelse og usikkerhet i vurderingen av læring, men §3 sier at EV-4-implementasjonen ikke er HF6 sin, og repoets EV-4 har ingen holdout ennå.
- **Planer og §:** HF6 §3, §10 og §14; HF2 EV-4.
- **Kanonisk eier (§24.1):** HF2 (evaluering); HF6 bruker resultatet.
- **Komponenter og kontrakter:** `ev.eval-lab` (active; «ingen holdout-sett ennå»), `ci.practice` (planned).
- **Midlertidig oppførsel:** ingen læringspåstand av typen «forbedret» uten holdout; en HF2-eid utvidelse av EV-4 kommer før CI-5 og CI-6; hvem som holder holdout-settet avklares ved utvidelsen.
- **Status:** `OPEN_LEAD`
- **Referanse:** `modules/self-modification/src/evolution/evals.ts`, `config/program/components/ev.eval-lab.json`.
- **Hvem avgjør:** lead under D-497 (HF2-pakken som utvider EV-4, før CI-5).

#### PCF-6-11 · Beslutnings-id-ene D-CI og D-PROG mot repoets D-nnn

- **Konflikt:** planens interne beslutnings-id-er (`D-CI-nn`, `D-PROG-nn`) har samme form som repoets D-nummer og kan forveksles med dem.
- **Planer og §:** HF6 (D-CI og D-PROG); D-523 punkt d.
- **Kanonisk eier (§24.1):** repoets D-logg.
- **Komponenter og kontrakter:** `program.canonical-index` (skjemaregelen i `packages/contracts/src/program/schema.ts`: bare `D-nnn` godtas som `decision_ref`).
- **Midlertidig oppførsel:** plan-interne id-er er referanser; en `D-CI-nn` får aldri en `D-nnn`; alias-tabellen føres av pakken som trenger den (D-515 har en).
- **Status:** `RESOLVED_BY_ADOPTION`
- **Referanse:** D-523 punkt d, D-515; `packages/contracts/src/program/schema.ts`, `docs/runbooks/WPCI0_INTERFACE_AUDIT.md` §9.
- **Hvem avgjør:** avgjort (D-523).

#### PCF-6-12 · Faseport og «Bygges IKKE»-lister (regel 10) mot HF6

- **Konflikt:** regel 10 og «Bygges IKKE»-listene i `IMPLEMENTATION_PLAN` (minnekurator-agent, selvreparasjon, autonom selvreparasjon utover signerte runbooks) og ikke-målene i `CANONICAL_SPEC` §1.2 (3-5 prosesser, ingen autonom selvreparasjon, ingen grafdatabase) står mot HF6 (konsolidering som ligner en minnekurator, læring fra hendelser og reparasjon, en hendelsesgraf). ADR-001 §4 X-21 sier at faseporten ikke kan anvendes mekanisk; D-406 og D-450 er eierens mandat for HF1 og HF2, ikke for HF6.
- **Planer og §:** HF6 §10 og §11; `CLAUDE.md` regel 10; `docs/IMPLEMENTATION_PLAN.md`; `docs/CANONICAL_SPEC.md` §1.2; ADR-001 §4 X-21.
- **Kanonisk eier (§24.1):** HF6 for læringen; regel 10 gjelder uendret.
- **Komponenter og kontrakter:** `ci.consolidation` og `ci.recall-unlearning` (planned), `core.memory`, `ua.incidents` (dormant).
- **Midlertidig oppførsel:** HF6-kode bygges som moduler i api og worker (ingen ny prosess), relasjonell graf i Postgres (ingen grafdatabase), og vakten K7d (ingen ci.*-komponent eier andres tabeller, ingen ny prosess); regel 10 og listene står uendret og binder; ingenting under «Bygges IKKE» bygges.
- **Status:** `OPEN_OWNER`
- **Referanse:** Q-114 pkt 4, Q-86 pkt 2; ADR-001 §4 X-21; D-406, D-450; `packages/contracts/test/wpci0-ownership-guards.test.ts`.
- **Hvem avgjør:** eieren (navngitt D-beslutning som sier hvilke linjer i listene og hvilken del av regel 10 som viker for HF6).

#### PCF-6-13 · Fasetabellen for CI-1 krever en autoritetsmodul som indeksen fører som planlagt

- **Konflikt:** fasevakten krever `mc.org-authority` (minst 0.1.0) for CI-1, men indeksen fører komponenten som planlagt (ingen kontrakt og ingen tabeller). Koblingen gir funnet `dependency_on_planned` for `ci.experience-ledger`, selv om organisasjonsprofil og medlemskap (migrasjon 160), organisasjonsøkter (162) og autoritetspolicyer (165) finnes bak flagg og er ført under `core.identity` og `core.policy`.
- **Planer og §:** HF6 CI-1; HF3 MC-2, MC-3 og MC-7.
- **Kanonisk eier (§24.1):** HF3 for organisasjons- og autoritetsmodellen; HF6 for fasevakten.
- **Komponenter og kontrakter:** `mc.org-authority` (planned), `ci.experience-ledger`, `ci.contracts` (fasetabellen i `packages/contracts/src/learning-phases.ts`), `core.identity`, `core.policy`, `program.canonical-index`.
- **Midlertidig oppførsel:** avhengigheten beholdes; indeksen står i rapportmodus med ett kjent funn (`dependency_on_planned`, `ci.experience-ledger` mot `mc.org-authority`); `guard.mode=enforce` settes ikke mens funnet står, og baselinen utvides ikke; CI-1-koden er sovende.
- **Status:** `OPEN_LEAD`
- **Referanse:** D-515, D-547, Q-115; `docs/runbooks/WPCI1A_EXPERIENCE_LEDGER.md`, `config/program/components/mc.org-authority.json`.
- **Hvem avgjør:** lead under D-497, før `guard.mode=enforce`: enten føres `mc.org-authority` med riktig status (den kan være delvis bygd), eller CI-1-tabellen endres (`ci.contracts`-versjonen økes).

## 6. Oppsummering (talt maskinelt)

Tallene er talt av et skript over radene i §5 (kommandoene i §4 gir de samme tallene per status og per plan), ikke skrevet for hånd. Status per 2027-01-02.

| Status | Antall |
|---|---|
| `RESOLVED_BY_ADOPTION` | 5 |
| `IMPLEMENTED_SAFE_DEFAULT` | 14 |
| `OPEN_OWNER` | 14 |
| `OPEN_LEAD` | 9 |
| `DEFERRED` | 9 |
| **Sum** | **51** |

| Plan | `RESOLVED_BY_ADOPTION` | `IMPLEMENTED_SAFE_DEFAULT` | `OPEN_OWNER` | `OPEN_LEAD` | `DEFERRED` | Sum |
|---|---|---|---|---|---|---|
| HF1 | 0 | 0 | 2 | 0 | 0 | 2 |
| HF2 | 0 | 2 | 3 | 4 | 3 | 12 |
| HF3 | 1 | 2 | 2 | 0 | 1 | 6 |
| HF4 | 1 | 1 | 1 | 0 | 5 | 8 |
| HF5 | 1 | 6 | 1 | 2 | 0 | 10 |
| HF6 | 2 | 3 | 5 | 3 | 0 | 13 |
| **Sum** | **5** | **14** | **14** | **9** | **9** | **51** |

**`OPEN_OWNER` (14 rader), gruppert som i Q-114.** Ingen av dem er avgjort; hver har en trygg standard som gjelder til eieren handler.

- Pkt 1, autonomi og modell-initiert autoritet (Q-86 pkt 2): `PCF-1-01` (eierens standardautonomi mot regel 2 og 8), `PCF-6-01` (§24.2 trinn 5 mot ADR-001 §2.1), `PCF-2-07` (EV-9 H1/H2 og en mulig ny handlingsklasse).
- Pkt 2, kryss-juridisk godkjenning mot regel 11 og D-41 (hjem: Q-112 pkt 1): `PCF-3-01`.
- Pkt 3, selvendring og autonom læring mot ADR-001 §2.3 punkt 2 og D-397: `PCF-2-01` (EV-6, EV-8, EV-9, EV-23; signering N22), `PCF-4-05` (publisering av ekspertversjoner; Q-100 pkt 1), `PCF-6-09` (live læring CI-7; Q-109 pkt 6).
- Pkt 4, faseporten (regel 10) og «Bygges IKKE»-listene mot HF6: `PCF-6-12`.
- Pkt 5, Domain Mastery (trading, sikkerhetsarbeid): `PCF-6-08`.
- Pkt 6, fysisk handling, NAS, betaling og personvern: `PCF-2-09` (separat vert), `PCF-3-05` (hva NAS-en er i miljøene; Q-103 pkt 1), `PCF-5-08` (RPO og RTO; Q-107 pkt 4, Q-62), `PCF-6-07` (retensjonsvinduer; Q-99 pkt 1, Q-109 pkt 4), `PCF-1-02` (personlig kontekst: DPIA og beslutning; D-635).

**`OPEN_LEAD` (9 rader).** Lead avgjør under D-497; eieren kan nedlegge veto: `PCF-2-04` (eierskap til EV-11-utfallslageret føres i indeksen), `PCF-2-08` (stagingstrategi), `PCF-2-10` (`JARVIS_EV_VERIFIED_GATES` mot evidensreferanser), `PCF-2-12` (etiketter for EV-22 og EV-23), `PCF-5-07` (flaggnavn før JX1b), `PCF-5-10` (telefoniflaggene før JX5c), `PCF-6-02` (erklæring av programindeksen; følger Q-115), `PCF-6-10` (holdout-utvidelse av EV-4 før CI-5), `PCF-6-13` (autoritetsmodulen i fasetabellen for CI-1).

**`DEFERRED` (9 rader)** hører til navngitte pakker: EV-13-pakken (`PCF-2-03`), PG2 (`PCF-2-05`), MC-6b og EV-12 (`PCF-2-11`), MC-13 del b (`PCF-3-04`), EX3 (`PCF-4-02`), MC-E3 og MC-12 (`PCF-4-03`), MC-E1 (`PCF-4-04`), MC-9 (`PCF-4-06`) og CI-11 (`PCF-4-07`).

Eierspørsmålene er samlet i Q-114; `guard.mode=enforce` og planenes tekst i repoet er Q-115.

## 7. Forbehold

- Radene er avledet fra analysene av planene (utenfor repoet) og kontrollert mot `main` per 2026-12-16 ved filsøk og lesing av D-rader og Q-rader (PCF-5-03 og PCF-5-09 på nytt per 2026-12-27; PCF-1-02 ført 2027-01-02). Ingenting er kjørt mot NAS eller live, og `IMPLEMENTED_SAFE_DEFAULT` er ikke `VERIFIED` (ADR-001 §2.4).
- Kandidat fra WP-WIRE1a som ikke er en rad: periodisk lesbar fileksport (`docs/MEMORY_ARCHITECTURE.md` §8) mot den step-up-vernede eksporten. Ingen av de seks planene er part (§1); trygg standard er kun step-up-ruten, og periodisk fileksport er `DEFERRED` (D-635).
- Planteksten ligger utenfor det offentlige repoet; en kontroll av en rad mot planens ordlyd krever tilgang til tekstene (JARVIS-173, Q-115).
- Registeret erstatter ingen regel og ingen D-beslutning (ADR-001 addendum 1 §7.6). En rad som blir lukket av en senere pakke oppdateres i samme PR som endringen.
