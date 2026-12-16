# ADR-001 – Dokumenthierarki for remedieringen

| Felt | Verdi |
|---|---|
| Dato | 2026-10-01 |
| Status | **PROPOSED** – blir gjeldende (interim) når PR-en som inneholder denne filen merges. Ingen del av dette er godkjent av en uavhengig reviewer ennå. |
| Fase | Remediering del 1 av 10 (`remediation/01-containment-baseline`) |
| Funn | JARVIS-058 (styring), JARVIS-059 (påstander vs. kode), JARVIS-100 (dokumentdrift); kryssversjonskonflikter X-01…X-05, X-09, X-21 i auditen |
| Beslutningslogg | D-363 i [DECISIONS_AND_ASSUMPTIONS.md](../DECISIONS_AND_ASSUMPTIONS.md) |
| Åpent spørsmål | Q-43 i [OPEN_QUESTIONS.md](../OPEN_QUESTIONS.md) (`MISSING_GOVERNING_INPUT`: HF6 / Continuous Intelligence v1.2). **Oppdatert 2026-12-16:** besvart av D-523; se addendum 1 (§7.4, `GOVERNING_INPUT_HELD_EXTERNALLY`) |

## 1. Kontekst

Auditen (`FINAL_AUDIT_REPORT*.md`, HEAD `35075a2`) fant at det ikke finnes noe formelt besluttet svar på «hvilket dokument gjelder»:

* `CLAUDE.md` og `CANONICAL_SPEC.md` rangerer CANONICAL_SPEC øverst, men CANONICAL_SPEC er selv «Utkast v1.0 – venter på Tobias sin godkjenning».
* Masterplan **v4.0** (Sovereign Autonomy) er de facto det alt UA-arbeid siterer, men er **aldri adoptert** ved en D-beslutning og er ikke nevnt i hierarkiet i `CLAUDE.md` (historikk per 2026-10-01; fra 2026-12-16 er v4.0 adoptert som HF1, se §7). Overskriften i v4.0-filen er en konverteringsmerknad, ikke Tobias-tekst.
* `CLAUDE.md` sier fortsatt «Fase 0 – ingen applikasjonskode godkjent» og har regel 2/8 (signert godkjenning, ingen destruktive handlinger uten bekreftelse) side om side med regel 11 (eier-suverenitet, A–D styrer *hvordan*, ikke *om*).
* Implisitt adopsjon (D-37, D-41, D-64, D-120, D-169/D-170) har overstyrt eldre klausuler (D-06, D-08, D-09, CANONICAL §1.1/§1.2) **uten** at noen D-beslutning navngir hva som erstattes.

Konsekvensen er at en agent eller person som følger `CLAUDE.md` bokstavelig får det motsatte av hva kodebasen gjør. Remedieringen trenger derfor ett eksplisitt, midlertidig hierarki som ikke svekker noe stilltiende.

## 2. Beslutning

### 2.1 Grunnregel: strengeste sikkerhetsregel vinner til en eksplisitt beslutning erstatter den

Ved motstrid mellom to dokumenter gjelder den regelen som **begrenser autoritet og eksponering mest**, helt til en daterte D-beslutning fra Tobias **navngir** regelen (D-ID, CLAUDE.md-regelnummer eller dokument + paragraf) den erstatter. Implisitt adopsjon, statusord og kodepraksis erstatter ingenting.

Gamle sikkerhetsinvarianter **bevares** inntil slik beslutning finnes. Det gjelder blant annet: signert godkjenning for klasse D (D-06, CANONICAL §1.1.10, SECURITY_MODEL §3), ingen destruktive handlinger uten eksplisitt bekreftelse (CLAUDE.md regel 8), menneskelig produksjons-merge-gate (D-08), kostgrenser 1 000 / 2 000 / 3 000 kr (D-09, D-187), ubetrodd innhold er data og aldri instruksjon (regel 7), ingen secrets i kode/logger (regel 1).

Regel 11 (D-41) beholdes uendret **for eier-initierte handlinger via eierflater** (dashbord, kommandosentral): A–D styrer hvordan en handling utføres, ikke om eieren har kapabiliteten. Den gir **ikke** språkmodellen autoritet. Modell-initiert autoritet er i denne fasen avgrenset av §2.3.

### 2.2 Hierarki (høyest først)

| # | Dokument | Rolle i remedieringen | Versjon / dato | Forgjenger → erstatter |
|---|---|---|---|---|
| 1 | **Eksplisitte D-beslutninger** i `docs/DECISIONS_AND_ASSUMPTIONS.md` (D-01…D-362 + D-363) | Bindende. Nyeste gjelder – men en D-beslutning svekker bare en sikkerhetsinvariant hvis den navngir den (§2.1). | løpende | – |
| 2 | **`CLAUDE.md`** «Ufravikelige regler» 1–12 og samarbeids-/GitHub-protokollen | Bindende for agenten. Innbyrdes spenning regel 2/8 ↔ 11 er løst i §2.1/§2.3. «Fase 0»-linjen er **utdatert** og overstyres av denne ADR-en og `PROJECT_STATUS.md`. | ingen versjon | – |
| 3 | `docs/CANONICAL_SPEC.md` | Sikkerhets- og arkitekturkrav (utkast, aldri godkjent). Brukes som *strengeste-regel*-kilde. | «Utkast v1.0» | utledet fra Masterplan v2.1; delvis overstyrt de facto av v4.0 – ingen formell erstatning |
| 3 | `ARCHITECTURE`, `SECURITY_MODEL`, `MEMORY_ARCHITECTURE`, `VOICE_ARCHITECTURE`, `DEPLOYMENT_STRATEGY`, `INTEGRATIONS` | Samme som CANONICAL_SPEC. | «Utkast v1.0» (+ tillegg) | utledet fra v2.1 |
| 4 | `docs/input/02_Jarvis_Masterplan_Sovereign_Autonomy_v4.0.md` | **Retning og UA-rekkefølge** (roadmap). Status: `ACKNOWLEDGED_NOT_ADOPTED`. Ingen v4.0-klausul svekker en invariant i §2.1 før en D-beslutning sier det. **Se addendum 1 (§7): fra 2026-12-16 `ACTIVE` som HF1 i nytt nivå 3 (D-523); raden står som historikk.** | v4.0, 2026-08-13 | bygger på v2.1; ikke formelt adoptert |
| 5 | `docs/input/01_Jarvis_Masterplan_v2.1.md` | Historisk kildedokument. | v2.1, 2026-08-12 | forgjenger for CANONICAL_SPEC og v4.0 |
| 6 | `IMPLEMENTATION_PLAN`, `RUNTIME_GATES`, `SOVEREIGN_GRADUATION_MATRIX`, `PROJECT_STATUS`, `OPEN_QUESTIONS` | **Statusdokumenter, ikke krav.** Ingen status kan overstyre et krav i nivå 1–5. | løpende | – |
| 7 | `FINAL_AUDIT_REPORT.md` / `_FULL.md` (HEAD `35075a2`) og `docs/remediation/*` | **Funn- og sporingsinput.** Funn er påstander som re-verifiseres mot gjeldende HEAD (se `FINDINGS_LEDGER.md`), ikke krav. | 2026-10-01 | den forrige auditen 2026-09-23 ble aldri triagert (0/3 P0 lukket) |

Eldre audit: `docs/audit/2026-09-23-full-project-audit/` – historisk, ikke triagert.

### 2.3 Interimsregler som gjelder fra denne PR-en (avgrenser bare – åpner ingenting)

1. **Modell-initiert autoritet** (chat, tale, Telegram, executive-jobber) er et **eksplisitt, lesende minimumssett** (`MODEL_SURFACE_ALLOWLIST`, klasse A). Ingen skriv/slett/send/betal/merge/eierkontroll-verktøy. Utvidelse krever en ny D-beslutning *og* at `assertReadOnlyModelSurface()` består.
2. **Ingen autonom selvmodifikasjon** og ingen issue-#68/PC-worker-løkke før remedieringsdel 9.
3. **Ingen vilkårlig kommandokjøring** via executive-jobber.
4. **Kostgrensen (3 000 kr/mnd) beholdes.** Fantomforbruk fjernes ved å prise modellene riktig, ikke ved å heve grensen.
5. **Merge-protokollen** (D-120/D-150/D-192 i `CLAUDE.md`) gjelder uendret for builder-agenten. Denne PR-en merges ikke av Claude.
6. **Statusord:** «VERIFIED», «LIVE-PROVEN» og «PRODUCTION_VERIFIED» krever et artefakt som finnes i repoet eller i en lenket CI-/host-kjøring på *gjeldende* kode. Ellers brukes ordforrådet i §2.4.

### 2.4 Felles statusordforråd (brukes i `FINDINGS_LEDGER.md` og statusdokumenter)

| Status | Betydning |
|---|---|
| `OPEN` | Funnet er re-verifisert som åpent, ingenting gjort. |
| `CONTAINED` | Den aktive faren er stengt i repoet (flate fjernet/frosset/bundet), men rotårsaken er ikke fikset. |
| `CODE_FIXED` | Kode + test finnes og består i CI, men er **ikke deployet** og **ikke runtime-verifisert**. |
| `DEPLOYED_UNVERIFIED` | Deployet, men uten runtime-bevis. |
| `VERIFIED` | Runtime-bevis (kommando-output / host-kjøring) på gjeldende kode finnes og er lenket. |
| `BLOCKED_EXTERNAL` | Krever host-/fysisk handling, repo-innstilling, credential, betaling eller juridisk aksept som Tobias må gjøre. |
| `MISSING_GOVERNING_INPUT` | Et styrende dokument som refereres finnes ikke i repoet. Ingen krav er hentet fra det. |
| `DEFERRED` | Bevisst utsatt til en navngitt senere fase. |

## 3. Manglende styrende input: `MISSING_GOVERNING_INPUT`

> **Addendum 1 (2026-12-16, D-523):** HF6 og de øvrige planene er levert og adoptert; tilstanden er nå `GOVERNING_INPUT_HELD_EXTERNALLY` (§7.4). Teksten under er registreringen fra 2026-10-01 og står som historikk.

**HF6 / «Continuous Intelligence v1.2» finnes ikke i repoet.** Søk gjort 2026-10-01 på HEAD:

* alle sporede filer (`git ls-files`) – ingen filnavn med `hf6` eller `continuous`;
* filnavn i alle `refs/remotes/origin/*` – kun `docs/input/01_…v2.1.md` og `02_…v4.0.md`;
* tekstsøk (inkl. filer som `grep` flagger som binære) i `docs/*.md`, `docs/*/*.md` og `CLAUDE.md` – ingen treff på «HF6» eller «Continuous Intelligence».

Konsekvenser:

* **Ingen krav er hentet fra HF6.** Ingenting i remedieringen påstår å følge den.
* Sikkerhetsarbeidet fortsetter (del 1 er ikke avhengig av den).
* Når filen leveres, skrives et **addendum** til denne ADR-en som registrerer versjon, forgjenger og hva den erstatter, og først deretter flyttes den inn i hierarkiet. Frem til da gjelder §2.1 (strengeste regel vinner).
* Tobias bes bekrefte om filen finnes, hvor, og hvilken versjon (Q-43).

## 4. Konflikter denne ADR-en håndterer midlertidig (ikke endelig løst)

| ID (audit) | Konflikt | Interim-håndtering |
|---|---|---|
| X-01 | Signert godkjenning klasse D (v2.1/CANONICAL/D-06) ↔ autonom D for eier (v4.0/regel 11) | Eier-flater: regel 11 (uendret). Modell-flater: ingen klasse B–D (§2.3 pkt 1). Endelig UX for klasse-D-bekreftelse hører til senere del. |
| X-02 | Utgående/destruktive handlinger uten bekreftelse | Ingen slike handlinger er modell-kallbare (§2.3 pkt 1). |
| X-03 | Kostgrenser | Beholdt (§2.3 pkt 4). |
| X-04 | Menneskelig merge-gate | D-120/D-150/D-192 for builder; ingen produkt-merge (selvmodifikasjon frosset). |
| X-05 | Autonom selvreparasjon/-modifikasjon | Frosset (§2.3 pkt 2). |
| X-09, X-21 | Leverandør uten benchmark; «Bygges IKKE»-lister | Ikke endret her; faseporten (regel 10) kan ikke anvendes mekanisk – avklares av Tobias/arkitekt. |

Øvrige X-rader (X-06…X-33) er **uendret og uløst** og følges i ledgeren under JARVIS-058/059/100.

## 5. Hva denne ADR-en IKKE gjør

* Den adopterer **ikke** v4.0 og oppdaterer **ikke** CANONICAL_SPEC.md (utkastet beholder sin overskrift).
* Den fjerner **ingen** eldre beslutning. Hver svekkelse krever en egen, navngitt D-beslutning fra Tobias.
* Den lukker **ikke** JARVIS-058/059/100 – den er første steg (`CODE_FIXED` i dokumentform, ikke `VERIFIED`).

## 6. Oppfølging

* `CLAUDE.md` får en kort henvisning til denne ADR-en (den utdaterte «Fase 0»-linjen slettes ikke – den merkes).
* Branch protection / påkrevd review på `main` hører til del 1 punkt 9 og er `BLOCKED_EXTERNAL` (se `PHASE_1_GATE.md`).
* Neste ADR (senere del): endelig godkjenningsmodell for klasse C/D (taint-gate, per-flate verktøysett, bekreftelse) – erstatter §2.3 pkt 1.

## 7. Addendum 1 (2026-12-16): HF1-HF6 adoptert som governing plansett (D-523)

Dette er addendumet §3 lover («når filen leveres, skrives et addendum som registrerer versjon, forgjenger og hva den erstatter»). Det er et TILLEGG: teksten i §1-§6 er uendret bortsett fra tre pekerlinjer (én i raden «Åpent spørsmål» i toppteksten, én tilføyd i §2.2-raden for v4.0 og én i innledningen til §3). §2.1, §2.3 og §2.4 er urørt, og §2.2 har ellers ingen endring.

| Felt | Verdi |
|---|---|
| Dato | 2026-12-16 |
| Beslutning | **D-523** i [DECISIONS_AND_ASSUMPTIONS.md](../DECISIONS_AND_ASSUMPTIONS.md) (eierens «Ja» i en interaktiv chat-økt 2026-12-16) |
| Versjon og forgjenger | Addendum 1 til ADR-001. Forgjenger: §2.2 (hierarkiet) og §3 (`MISSING_GOVERNING_INPUT`) slik de stod 2026-10-01. |
| Besvarer | Q-43 (besvart), Q-86 pkt 1 (besvart; pkt 2 til 4 er åpne) og første halvdel av Q-90 pkt 1 (`enforce` er åpen). |
| Status | Beslutningen er eierens. Nivåplasseringen (§7.3) er leads tolkning, og eieren kan innskrenke den eller legge ned veto mot den når som helst. Addendumet gjelder fra merge av PR-en som inneholder det. Alt er `NOT VERIFIED` mot NAS og live. |
| Åpent som følge | [Q-114](../OPEN_QUESTIONS.md) (konflikter som trenger eierens navngitte valg), [Q-115](../OPEN_QUESTIONS.md) (planenes tekst inn i repoet krever et privat repo; `enforce` avgjør lead) og JARVIS-173 i [FINDINGS_LEDGER.md](FINDINGS_LEDGER.md). |
| Register | [PROGRAM_CONFLICTS.md](../PROGRAM_CONFLICTS.md) |

### 7.1 Beslutningen

Eieren ble spurt direkte i en interaktiv chat-økt 2026-12-16 om HF1-HF6 skal være det styrende plansettet, og svarte «Ja» på denne teksten (lead-forslaget, ordrett):

> «HF1-HF6 adopteres som governing plan-sett (HF6 §24, D-PROG-11) med konfliktrekkefølgen i §24.2. CLAUDE.md regel 1-12 og ADR-001 §2.1 står uendret til jeg navngir en bestemt regel som skal vike.»

Det er den navngitte D-beslutningen som §3 og Q-86 pkt 1 ber om. Den adopterer plansettet; den erstatter ingen regel (§7.3 og §7.6).

### 7.2 Hva som adopteres: versjon, forgjenger og fingeravtrykk

Eksakt utgave er festet med SHA-256 av eierens PDF slik den ble levert 2026-11-26. PDF-ene og tekstene ligger IKKE i repoet (§7.4); fingeravtrykket gjør at den som har filen kan kontrollere at det er samme utgave som er adoptert (`sha256sum <fil>`).

| Plan | Versjon | Domene (jf. manifestet) | Forgjenger | SHA-256 av eier-oppbevart PDF | Status etter addendumet |
|---|---|---|---|---|---|
| HF1 | v4.0 | `autonomy` | Masterplan v2.1 (forblir historisk) | `28fb8ad39422f53544d04c912b367cc6f991fab5df56f1f22283f0ad293b6abe` | `ACTIVE` |
| HF2 | v1.2 FINAL | `evolution` | ingen i repoet (v1.1 omtales av HF5; historisk) | `400245fe7045978393fb249918b7228b88b61476e951657060e6e589cabe827d` | `ACTIVE` |
| HF3 | v1.3 FINAL | `multi-tenant-trust` | ingen i repoet | `0f20269e4b65a7fd13f1055dd3f5a696e3d9fee446d60a68199a45905f1a8c3b` | `ACTIVE` |
| HF4 | v1.2 FINAL | `expertise` | ingen i repoet | `7a1c6ad0ab143466dd2c4e2a023ea00406f9ef478a6f957acf8a4aa159764061` | `ACTIVE` |
| HF5 | v1.1 | `continuity` | ingen i repoet | `e8583e98ea54caf78440d90fa9afd9c84a1e3280fada936b91856edb5dcc5d7d` | `ACTIVE` |
| HF6 | v1.2 FINAL (governing edition) | `continuous-intelligence` | ingen i repoet | `7e341ca046b1fd489f8fec7633f7db6459ed5ae1bf904b1fd94e9206cc5806c8` | `ACTIVE` |

`config/program/manifest.json` fører de samme seks planene som `ACTIVE` med `decision_ref` `D-523` (versjonsnummeret uten «FINAL»; `guard.mode` er fortsatt `report`). Det er høyst én `ACTIVE` versjon pr. domene. v2.1 har ingen manifestoppføring og forblir historisk kildedokument.

### 7.3 Hva erstattes: ingen regel og ingen D-beslutning, kun nivåplassering

§2.2 får ett nytt nivå for planene. Tabellen under er den NYE rekkefølgen (høyest først); alt annet i §2.2 står som det står.

| # | Dokument | Endring |
|---|---|---|
| 1 | Eksplisitte D-beslutninger (løpende, inkludert D-523) | uendret |
| 2 | `CLAUDE.md` «Ufravikelige regler» 1-12 og samarbeids-/GitHub-protokollen | uendret |
| 3 | **HF1-HF6 (governing plansett)** | **nytt nivå.** HF1 v4.0 går hit fra det gamle nivå 4 (retning, `ACKNOWLEDGED_NOT_ADOPTED`). |
| 4 | `docs/CANONICAL_SPEC.md` og de øvrige arkitekturdokumentene (gammelt nivå 3) | rykker ett nivå ned; rollen som strengeste-regel-kilde er uendret |
| 5 | `docs/input/01_Jarvis_Masterplan_v2.1.md` | uendret; historisk kildedokument og forgjenger for HF1 v4.0 |
| 6 | Statusdokumenter | uendret |
| 7 | Audit- og remedieringsdokumenter | uendret |

Tre presiseringer: (a) Nivå 3 kan aldri svekke nivå 1 eller 2: en plan overstyrer ingen D-beslutning og ingen av «Ufravikelige regler» 1-12. (b) Plasseringen over nivå 4 avgjør ingen sikkerhetsmotstrid: §2.1 gjelder uendret (strengeste regel vinner til eieren NAVNGIR regelen som skal vike), og sikkerhetskrav i `CANONICAL_SPEC` og `SECURITY_MODEL` gjelder via §2.1. (c) Mellom planene er det §24.1 og §24.2 (§7.5), ikke nivåtallene, som avgjør.

### 7.4 Statusendring: fra `MISSING_GOVERNING_INPUT` til `GOVERNING_INPUT_HELD_EXTERNALLY`

`MISSING_GOVERNING_INPUT` for HF6 (§3, Q-43) er lukket for registreringens del: filen er levert, versjonen er registrert (§7.2) og adopsjonen er navngitt (D-523). Teksten ligger likevel ikke i det offentlige repoet: PDF-ene er eier-oppbevarte, repoet er offentlig lesbart og planene er merket «Privat» (Q-86 pkt 4, Q-97 og Q-104). Ordforrådet i §2.4 får derfor ett ord til (§2.4 selv er uendret):

| Status | Betydning |
|---|---|
| `GOVERNING_INPUT_HELD_EXTERNALLY` | Et styrende dokument er levert, versjonsregistrert og adoptert, men teksten er eier-oppbevart og hash-pinnet (§7.2), ikke i det offentlige repoet. CI og den eksterne arkitekten kan ikke kontrollere klausuler mot den. Lukkes når repoet er privat og tekstene er lagt inn i `docs/input/` av en egen PR (JARVIS-173, `BLOCKED_EXTERNAL`; Q-115). |

Ordet gjelder HF2 til HF6. HF1 v4.0 ligger fra før som en konvertert tekst i `docs/input/`; at den er lik den adopterte PDF-utgaven er IKKE kontrollert her (hashen i §7.2 gjelder PDF-en). Så lenge repoet er offentlig skal ingen plantekst siteres i repoet: parafraser og referanser (plan-id, §-nummer og plan-interne id-er som `D-PROG-11`) er greit.

### 7.5 Konfliktprosedyren (HF6 §24.2 i egne ord) og registeret

Mellom planene løses en konflikt i denne rekkefølgen (§24.1 gir domeneeierne; teksten er parafrasert, ikke sitert):

1. Lov, plattformvilkår, kontrakter og tredjeparters rettigheter utenfra er en ytre grense som ingen intern plan kan flytte.
2. Ved motstrid mellom to planer avgjør den kanoniske eieren av domenet (§24.1): en spesifikk eierregel går foran en allmenn omtale i en annen plan.
3. HF3 avgjør juridisk tenant, kryss-organisasjon, secrets, root og recovery, leverandørens datagrense og konstitusjonell sikkerhet.
4. HF2 avgjør selvendring, evaluering og release, aktivering av evner, tilbakerulling og regler som hindrer at evolusjon utvider sin egen myndighet.
5. HF1 avgjør eierens autonomi og behandlingen av utførelse, så lenge handlingen er dekket av legitim myndighet og ingen strengere grense i HF3 eller HF2 gjelder.
6. HF4, HF5 og HF6 avgjør bare i sine egne data- og arbeidsflytdomener, og ingen av dem kan gi myndighet til seg selv eller til hverandre.
7. Kolliderer to regler likevel, opprettes en `PROGRAM_CONFLICT` med scope, eier, berørte versjoner og kontrakter og midlertidig nedgradert oppførsel. Ingen stille vinner.

Trinnene gjelder KONFLIKTER MELLOM PLANENE. De gjør ingen plan til vinner over nivå 1 og 2 eller over §2.1. Trinn 3 (HF3-forrang) og trinn 5 (HF1-forrang for eierautonomi) er kandidater til å la en regel vike (Q-86 pkt 2): slike konflikter står som `OPEN_OWNER` i registeret med trygg standard, ikke som avgjort (Q-114).

Registeret er [PROGRAM_CONFLICTS.md](../PROGRAM_CONFLICTS.md). En konflikt som ikke står der er ikke avgjort. En rad lukkes bare av en navngitt D-beslutning (D-523 for dem adopsjonen selv løser) eller av kode og tester som implementerer den trygge standarden.

### 7.6 Eksplisitt IKKE endret

* `CLAUDE.md` «Ufravikelige regler» 1-12 (byte-identiske) og regel 10 (faseporten og «Bygges IKKE»-listene). Spenningen mellom regel 10 og HF6 er en åpen konflikt i registeret.
* ADR-001 §2.1 (strengeste sikkerhetsregel vinner), §2.3 (interimsreglene) og §2.4 (ordforrådet; §7.4 legger til ett ord).
* D-41, D-64, D-120, D-150, D-192, D-397, D-406, D-496 og D-497 (vilkår og `HARD_EXTERNAL_BLOCKER`), og D-497 pkt 5: en `PROGRAM_CONFLICT` bygges med trygg standard og logges.
* `docs/CANONICAL_SPEC.md` og de øvrige arkitekturdokumentene: innholdet er urørt (§5 gjelder videre for CANONICAL_SPEC). Programindeksen (`config/program/`, D-498) er ikke erklært som `CANONICAL_SPEC` (D-PROG-03).
* `guard.mode` er `report`; å slå på `enforce` er et eget, senere steg som lead avgjør (D-497; Q-115 pkt 1).
* Q-86 pkt 2 er ÅPEN: ingen regel er navngitt for erstatning.
* Byggeordren (D-496: bygg alt; D-406: planene én og én som skrevet) er uendret; adopsjonen styrer bare hva som gjelder ved konflikt.

### 7.7 Åpent og `NOT VERIFIED`

* Tekstkontroll: planteksten (HF2 til HF6) ligger ikke i repoet (§7.4; JARVIS-173).
* Håndhevelse: `enforce` er ikke slått på og indeksen er ikke ført (JARVIS-125 og JARVIS-148); ingen programport er `PASS` (alle 17 er `OPEN`).
* Kandidater til regelerstatning er åpne i Q-114 og Q-86 pkt 2.
* Alt er docs og config, pluss én rettet testtittel (`packages/contracts/test/program-index-fix1-rules.test.ts`; ingen kjøretidskode er endret): ingenting er kjørt på NAS.
