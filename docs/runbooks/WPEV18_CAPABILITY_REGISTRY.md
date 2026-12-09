# WP-EV18 (del a): Capability Registry for lærte evner (skills)

**Status: DORMANT / BUILT_UNWIRED og `NOT VERIFIED`.** Registeret er bygd og testet med enhetstester og mot ekte embedded Postgres 16 (runtime-rollen, RLS og triggere gjelder), men ingenting er koblet: ingen fil under `apps/*` importerer
pakken, det finnes ikke noe flagg, og tabellene er tomme til noe kobler registeret. Ingenting er observert på NAS eller live. Dette er **del a** av HF2 EV-18 (registeret, livssyklusen, kodevakten, databasevakten og lese-flaten for HF6);
oppdagelse og prototype (EV18b) og gateway-hooken (EV18c) er IKKE bygd (§11).

`CORE_DEPENDENCY_DECISION_REQUIRED=false` (D-64): registeret er `JARVIS_CANONICAL`. Det er Jarvis' egen domenemodell for lærte evner og ingen ekstern leverandør; connector-registeret og SDK-manifestene leveres inn som DATA gjennom en
katalogport, og modulen importerer dem aldri. Ingen leverandør, ingen nettverkstilgang, ingen fil-tilgang og ingen ny avhengighet i modulen.

## 1. Filene

| Hva | Fil |
| --- | --- |
| Kontrakter (tilstander, aktører, porter, hendelsen, lese-grensesnittet, kjede-hash i TypeScript) | `packages/contracts/src/capability-registry.ts` |
| Skill-modell og kanonisk spesifikasjon (`spec_hash`) | `modules/capability-registry/src/skill.ts` |
| Beregnet klasse (A-D og E1-E3), ren og monoton | `modules/capability-registry/src/risk.ts` |
| Livssyklus: kanttabell, aktørmatrise, bevis, godkjenningskontroll | `modules/capability-registry/src/lifecycle.ts` |
| Feil (lukket årsak, stabil DX0-kode) | `modules/capability-registry/src/errors.ts` |
| SQL-laget (eneste sted som skriver) og lese-implementasjonen | `store.ts` (intern), `reader.ts` |
| Skriving: registrering, overganger, seeding, verifisering | `service.ts` (nås kun via `@jarvis/capability-registry/writer`) |
| Drift mot katalogen | `drift.ts` |
| Skjema, triggere og `capability_registry_verify` | `modules/core/src/db/migrations/284_capability_registry.sql` |
| Hendelsestypen `CapabilityStateChanged` | `packages/contracts/src/event-types.ts` (registrert, eier `ev.capability-registry`) |
| Programindeks-skjerv | `config/program/components/ev.capability-registry.json` |

Pakken har to inngangspunkter: `@jarvis/capability-registry` (lese-flaten: modell, klasseberegning, rene regler, feil, leser, drift) og `@jarvis/capability-registry/writer` (skrive-flaten). HF6 og en senere gateway-hook importerer kun
`@jarvis/contracts`, aldri pakken. Importgraf-vakten (`wpev18-importgraph.test.ts`) lister de ENESTE lovlige importørene; i dag er listene tomme.

## 2. Modellen

- En **skill** har en stabil, opak identitet (`ev_capability_id`, `cap_` + 24 heksadesimale tegn), en lesbar `slug` (`tool_id.action` for en seedet skill) og en `origin`: `grandfathered` (seedet fra eksisterende verktøy), `discovered` (oppdaget eller bygd av en pipeline) eller `manual` (registrert av eieren).
- En **versjon** er uforanderlig (semver, rene tall). Spesifikasjonen er kanonisk JSON (sorterte nøkler, sorterte og dedupliserte lister, høyst 32 KB) og `spec_hash` er SHA-256 over teksten. Databasen regner hashen på nytt.
- Spesifikasjonen har ingen fritekst: `tool_refs` (`(tool_id, action)`, REFERANSER til verktøyregisteret, aldri en kopi av klassetabellen), `permissions` (scopes, minnerom les/skriv, utgående domener, erklærte berøringsflater; minste privilegium: ingenting
  deklarert er ingen tilgang), `model_requirements` (flagg fra modellprofilene), `eval_suite_ref` (suite og SHA-256-digest), digest av inn-/ut-skjema og `claimed` (klassene skillen PÅSTÅR; aldri lavere enn utledet).
- **Tilstanden er per (skill, versjon) og er siste overgang** i `capability_registry_transitions`. Det finnes ingen tilstandskolonne og ingen visning, så det finnes ingen kopi å drifte fra.
- Fire tabeller (alle `ORG_OWNED`, RLS FORCE, `jarvis_app` kun SELECT og INSERT, UPDATE/DELETE/TRUNCATE avvises av triggere): `capability_registry_skills`, `capability_registry_versions`, `capability_registry_transitions` og
  `capability_registry_review_requests` (forespørsler om gjennomgang; endrer aldri en tilstand).

## 3. Beregnet klasse (K2)

To rene, tabelldrevne og monotone funksjoner (mer kapabilitet gir aldri lavere klasse) over FAKTAENE i katalogen (`risk`, `effect`, `network`, `sensitivity`, `step_up_required`) og skillens deklarerte tilganger. Resultatet er alltid maks over bidragene.

- `computeRiskClass` (A-D): maks av hver referanses deklarerte risiko, effektens minimum (`read` A, `write` B, `send`/`pay`/`delete`/`control` C; identisk med verktøymanifestets `MIN_RISK_BY_EFFECT`, pinnet av en test), step-up (minst C), utgående domener (minst C),
  skriving til minne (minst B); en erklært berøringsflate gir D.
- `minimumActivationClass` (E1-E3): E1 (canary) er gulvet. E2 (eieren signerer) hvis noen referanse har risiko C/D, utgående nett, privat eller begrenset sensitivitet, en skrive-/send-/slette-/betal-/kontrollhandling eller step-up, eller hvis skillen
  deklarerer utgående domener, skriving til minne eller lesing av et privat minnerom (personal, health, home, guest). **E3** (authority, credentials, beskyttede stier): et verktøy i et lukket authority-navnerom (`owner_controls`,
  `self_modification`, `infisical`) eller en erklært berøringsflate.
- **E3 kan aldri registreres** (`e3_rejected`): kun en seedet, grandfathered baseline kan være E3, og den er frosset (eneste overgang er avvikling, og kun av eieren). E-klassene har paritet med `EvChangeClassSchema` (EV-0-konstitusjonen).
- En skill kan HEVDE en høyere klasse (den vinner) men ikke en lavere (`class_understated`).
- BEGRENSNING: E3-deteksjonen bygger på erklæring og de lukkede navnerommene. Registeret kan ikke se hva en skill faktisk gjør; den reelle grensen er konstitusjonens beskyttede stier, sandkassen, evalueringen og eierens godkjenning.

## 4. Livssyklus og aktørmatrise (K3)

Kanter: `DISCOVERED -> SANDBOX -> VERIFIED -> APPROVED -> ACTIVE`, og enhver ikke-terminal tilstand `-> DEPRECATED` (terminal; en ny versjon er en ny rad fra `DISCOVERED`). En ny versjon arver aldri en tidligere versjons tilstand.

| Kant | Aktører | Klasse | Bevis (`evidence.kind`) |
| --- | --- | --- | --- |
| ingen -> DISCOVERED | `discovery`, `evolution_pipeline`, `owner` | E1, E2 | `registration` (kilde-ref) |
| DISCOVERED -> SANDBOX | `discovery`, `evolution_pipeline`, `owner` | E1, E2 | `sandbox_run` (`credential_scope` = `none` eller `sandbox`, aldri produksjon) |
| SANDBOX -> VERIFIED | `release_pipeline`, `owner` | E1, E2 | `eval_result` (samme suite og digest som versjonen, `pass`) |
| VERIFIED -> APPROVED | `owner` (alltid med godkjenning) | E1, E2 | `owner_approval` |
| APPROVED -> ACTIVE | `owner` (godkjenning) | E1, E2 | `owner_approval` |
| APPROVED -> ACTIVE | `release_pipeline` | kun E1 | `canary` (`pass`) |
| ikke-terminal -> DEPRECATED | `owner`, `release_pipeline` (E3 kun `owner`) | E1, E2 (E3 fra ACTIVE kun `owner`) | `deprecation` (lukket årsaksvokabular) |
| ingen -> ACTIVE | `system_seed` | alle (E3 kun her) | `baseline` (digest av katalogen), kun for `grandfathered`, én gang per skill |

- `learning_projection` (HF6) kan ALDRI gjøre en overgang; den kan kun legge en forespørsel (`requestReview`). Ingen kodevei lar læringen sette ACTIVE.
- Maks én ACTIVE versjon per skill: en ny aktivering avvikler den forrige i SAMME transaksjon (først `ACTIVE -> DEPRECATED` med `superseded`, så den nye aktiveringen).
- Aktørens referanse er et pseudonym og må stemme med typen: eier er `user:<pseudonym>`, alt annet er `service:<komponent>`. Merk: databasen og tjenesten kan ikke bevise at et kall faktisk kommer fra eieren for kanter UTEN godkjenning
  (aktøren er det kalleren oppgir); for APPROVED og eierens ACTIVE bevises det av den signerte godkjenningen (§5).
- Tjenesten sjekker i denne rekkefølgen, og hver avvisning har en lukket årsak og en stabil DX0-kode (`errors.ts`; ingen ny kode er innført): idempotens, finnes skill og versjon, ferskt hode (`expected_prev_hash`), kant/aktør/klasse, godkjenning eller bevis,
  så i én transaksjon under tenantens advisory-lås: alt på nytt mot databasens egen tilstand, engangsbruk, avvikling av forrige ACTIVE, innsetting og revisjon. Et avslått forsøk revideres også (`capability_registry.transition_denied`).
- **Idempotens** (`idempotency_key`, unik per tenant): en gjentakelse gir den lagrede raden og aldri en ny rad, men KUN for den samme handlingen. En overgang må ha samme skill, versjon, måltilstand og aktør (og samme `approval_ref` når den oppgis);
  en registrering må ha samme versjon, aktør, spesifikasjon (hash) og skill (slug for en ny skill, id for en ny versjon) og får de LAGREDE klassene tilbake (aldri regnet på nytt mot en katalog som kan ha flyttet seg). Alt annet gir `idempotency_conflict`.
  Avviklingen av forrige ACTIVE får en avledet nøkkel (`sup.` + 40 tegn av SHA-256 av kallerens nøkkel), så en lang nøkkel aldri sprenger lengdegrensen.

## 5. Godkjenning (porten `ActivationAuthorityPort`)

Registeret krever en injisert port som VERIFISERER en godkjenning (`verify(ref, expected)`); den forbruker ingenting. Registeret STOLER IKKE på svaret: hvert felt sammenlignes på nytt mot det som venter.

- **Bundet** til (tenant, `ev_capability_id`, versjon, `spec_hash`, måltilstand APPROVED eller ACTIVE). En godkjenning for en annen versjon, hash, tenant eller måltilstand avvises.
- **Godkjenneren** må være eieren (`approver_kind = owner`) og være den samme som aktøren (en pipeline kan ikke bære en annens godkjenning).
- **Utløp**: levetid over 5 minutter avvises, utstedt mer enn 30 sekunder frem i tid avvises, utløpt avvises (utløpstidspunktet er eksklusivt). Klokken er injisert.
- **Engangsbruk** håndheves av registeret selv: `UNIQUE (tenant_id, approval_ref)` (en avvist overgang bruker ikke opp godkjenningen). En port som kaster er fail-closed (`approval_rejected`).
- Beviset for en godkjenningskant bygges av registeret (ikke av kalleren) fra den verifiserte godkjenningen.
- Porten er IKKE bygd her: den kobles ved EV18c/EV22 (Policy Gateway og owner-controls med enhetssignert step-up). Tester bruker en fake som aldri sammenligner bindingen selv.

## 6. Skjema, hash-kjede og verifisering (K4/K5)

- **Hash-kjede per tenant**: en BEFORE INSERT-trigger tar en advisory-lås per tenant og setter `seq` (1, 2, 3 ... uten hull), `prev_hash`, `spec_hash`, `at` (databasens klokke) og `entry_hash`. Kallere kan ikke velge rekkefølge, tid eller hash.
  `entry_hash` = SHA-256 over (prev_hash, tenant, seq, skill, versjon, fra, til, aktørtype, aktør, kilde, task_id, session_id, spec_hash, approval_ref, idempotensnøkkel, bevis, tidspunkt) med US (0x1f) som feltskille. Formelen er speilet i
  TypeScript (`capabilityChainHash`/`verifyCapabilityChain`) med paritetstest mot SQL.
- **`capability_registry_verify(tenant)`** regner kjeden på nytt (også at overgangens `spec_hash` stemmer med versjonen og at versjonens tekst stemmer med hashen) og gir første ødelagte `seq`. Funksjonen krever riktig tenant-kontekst for en rolle under RLS.
  `CapabilityLifecycleService.verifyChain` kjører SQL-verifiseringen, TypeScript-verifiseringen og en kontroll av at hver lagret spesifikasjon er nøyaktig kanonisk, og rapporterer alle tre.
- **Databasen er siste skanse** (kodevakten er primær): `capability_registry_edge_rule` speiler `assessEdge` (uttømmende paritetstest: 1512 kombinasjoner), bevisskravet per kant, `approval_ref` påkrevd for APPROVED og eierens ACTIVE, maks én ACTIVE, spesifikasjonens
  hash og eval-suite-paret. Alle funksjoner har pinnet `search_path` (SHADOW1) og er merket for MC8a (`-- jarvis-class:`).
- **Tamper-testene** viser at en endring som superbruker (med triggerne omgått) oppdages: 13 typer endring oppdages av både SQL- og TypeScript-verifiseringen.
- **AVGRENSNING (NOT VERIFIED)**: et kuttet HALE (siste rader slettet) er en gyldig, kortere kjede uten et eksternt sjekkpunkt (HF3 MC13b/D-MC-31 er neste slice); en konsument som holder forrige hode oppdager tilbakerulling (`transitionsSince` gir hodet).
  En databaseadministrator som deaktiverer triggerne kan skrive om hele kjeden. Databasen kan IKKE verifisere godkjenningens signatur: en skriver med fri SQL kan sette inn en påstått `approval_ref` (samme tillitsnivå som `audit_events`).

## 7. Lese-flaten (K6) og hendelsen (K7)

`CapabilityRegistryReader` har en LUKKET liste metoder (pinnet av en test), og ingen av dem flytter en tilstand: `get`, `list` (paginert på `ev_capability_id`), `stateOf` (virksom versjon: den aktive, ellers den høyeste), `head`,
`transitionsSince(tenant, seq)` (den monotone, kjedede strømmen HF6 poller; en konsument kan verifisere en side med `verifyCapabilityChain`) og `requestReview` (legger kun en forespørsel i `capability_registry_review_requests`, idempotent).

- **Revisjon**: hver overgang skriver `audit_events` (`writeAudit`, merket person, tenant, kilde, `task_id`, `session_id`) i SAMME transaksjon.
- **Hendelsen `CapabilityStateChanged`** (HF6 App B: `ev_capability_id`, forrige og ny tilstand, versjon, policy-refs) sendes ETTER commit via den eksisterende `EventWriter.append` med `idempotency_key = entry_hash`. Den sendes KUN ved en ekte tilstandsendring
  (opprettelse og seeding har ingen forrige tilstand og leses via `transitionsSince`). En utboks som feiler endrer ikke overgangen: den er committet og rapportert (kun feilklassen), og `transitionsSince` er alltid den autoritative strømmen.
  DEFERRED: samme-transaksjon-utboks via DX1.
- Konformitet mot HF6-konsumentens minimum (CI0): en lokal kopi av minimumsskjemaet er pinnet i `wpev18-events.test.ts`; konformitet mot den ekte `CI_EVENT_CATALOG` er DEFERRED til CI0 er flettet (testen kjører da automatisk).
  KJENT GRENSE (meldt): CI0 avviser en versjon med sju siffer eller flere uten bokstav (`numeric_only`), selv om registerets semver tillater den.

## 8. Seeding og drift (K8)

- `seedBaseline(tenant)` leser katalogen gjennom `CapabilityCatalogPort` (DATA fra verktøymanifestet, `CONNECTOR_REGISTRY` og SDK-manifestene) og lager ÉN grandfathered skill per `(tool_id, action)`, direkte ACTIVE via `system_seed` med baseline-digesten som bevis.
  E3-verktøy lagres frosset. Seedingen er **idempotent**: samme katalog gir ingen nye rader, og en avviklet seedet skill gjenoppstår ikke.
- Første seeding **forsegler** baselinen for tenanten. Etter det blir NYE katalogoppføringer registrert som `DISCOVERED` (aldri ACTIVE) av `discovery`-aktøren, og en ny E3-oppføring avvises og rapporteres (`rejected`).
- D-41-gap fra connector-manifestene (`d41_audit.gaps`) føres som `capability_gaps` i rapporten: DEFERRED/PARTIAL, synlig og aldri stille utelatt (en avledet projeksjon, ikke lagret).
- `detectDrift(leser, tenant, katalog)` melder, synlig og aldri stille: `tool_missing`, `class_raised`, `class_lowered`, `spec_unreadable` og `unregistered_tool`. Drift endrer ingenting; `reviewRequestsForDrift` bygger gjennomgangsforespørsler (idempotente).
- Fixturen mot de EKTE registrene (`test/support/real-catalog.ts`) gir 478 handlinger i 64 navnerom (E1: 85, E2: 387, E3: 6 = `infisical.*`; risiko A 248, B 141, C 55, D 34) og 22 D-41-gap; seedingen gir nøyaktig 478 skills, og drift mot den samme katalogen er tom.
  `owner_controls.*` og `self_modification.*` (også E3) ligger utenfor `productionConnectorDefinitions()` og er derfor ikke med i fixturen (NOT VERIFIED mot hele produksjonsmanifestet; det kobles i EV18c).

## 9. Sikkerhetsflater (til reviewer)

- Registeret er et kontrollplan uten utførelse: det kaller ingen leverandør, ingen modell og ingen verktøy, og leser ikke klokken, miljøvariabler, filsystemet eller nettverket selv (vakt (c), `wpev18-tripwires.test.ts`).
- Ubetrodd innhold er data (regel 7): hvert felt har et låst format (ingen fritekst); hemmelighetsskanneren (`scanStructuredForSecrets`, SEC2) kjøres over ALT en kaller bestemmer (spesifikasjon, bevis, slug, aktør, kilde, task-id, nøkler) FØR lagring, og et funn
  AVVISER innsettingen (aldri redigering: en kanonisk, hashet tekst kan ikke endres).
- Tenant-isolasjon: RLS FORCE, tenant-låsen tas først i hver skrivende transaksjon, og en annen tenant ser ikke og kan ikke flytte en skill.
- Skrive-API-et er ikke på lese-flaten; `modules/{tool-gateway,policy,core}` og `packages/contracts` importerer aldri pakken; ingen annen tabell eller modul har et skill-register (PGA-regelen `single-capability-registry` er uendret).
- `modules/capability-registry/src` importerer kun `@jarvis/contracts`, `@jarvis/core`, `zod`, `node:crypto` og typer fra `pg`.

## 10. Rollback, drift og eierhandlinger

- **Rollback**: forover-only migrasjon (284); ingen DROP/RENAME/DELETE. Registeret er ikke koblet til noen kjøretid og har ingen flagg, så en feil kan ikke nå produksjon: fjern ingenting, ikke koble. Tabellene er tomme til noe kobler registeret; eldre kode ignorerer dem.
- **Eierhandlinger**: ingenting aktiveres uten eierens signerte godkjenning (E2 og APPROVED) eller en release-pipeline med canary (kun E1). Eieren må i EV18c velge hvilken signeringsvei som brukes og ta stilling til om seedingen skal kjøres per tenant.
- **Ingen handling kreves nå**: ingen host- eller NAS-handling, ingen secret, ingen betaling.

## 11. Hva som er DEFERRED (ikke bygd her)

- EV18b: oppdagelse og prototype i sandkasse (venter EV-3, EV-6 og I2). EV18c: gateway-hook (kun registrerte ACTIVE skills kan kalles for nye skills; venter T1 og AUTH2a/b; flagg `JARVIS_EV_SKILL_GATE`).
- Aktiveringsautoritetens ekte implementasjon (EV18c/EV22), kontrollsenter-visning (EV-22/EV-23), samme-transaksjon-utboks (DX1), eksternt sjekkpunkt for hale-kutt (MC13b), konformitet mot den ekte `CI_EVENT_CATALOG` (CI0).
- Seeding av hele produksjonsmanifestet (inkl. `owner_controls.*` og `self_modification.*`) mot en ekte tenant: ikke kjørt.

## 12. Tester og NOT VERIFIED

Alle tester kjører mot ekte embedded Postgres 16 som runtime-rollen (`jarvis_ev18`, medlem av `jarvis_app`, NOSUPERUSER, NOBYPASSRLS); superbruker brukes kun til å så og til å tukle. Kjør som OS-bruker `postgres`:
`pnpm exec vitest run --maxWorkers=2 modules/capability-registry/test`.

- Enhet og orakel: `skill` (46), `risk` (65; fast seed), `lifecycle` (41; uavhengig orakel over 2268 kombinasjoner), `errors` (7), `drift` (15).
- Database: `wpev18-db-schema` (11), `wpev18-db-backstop` (36; trigger-matrise, tamper), `wpev18-service-register` (28), `wpev18-service-transition` (56; samtidighet, godkjenning, idempotens), `wpev18-reader` (22),
  `wpev18-seed-drift` (25; også 510 skills over listetaket), `wpev18-seed-real` (15; de ekte registrene), `wpev18-events` (10).
- Vakter: `wpev18-importgraph` (12) og `wpev18-tripwires` (18; vaktene (a)-(f)).
- Totalt 15 filer og 407 tester. Mutasjonsbevis (byggerens verktøy, utenfor repoet): 147 mutanter mot sluttkoden (kanttabell, aktør per kant, bevis per kant, godkjenningens binding, replay og utløp, klasseberegning, maks én ACTIVE,
  hash TS mot SQL, trigger-backstop, `UNIQUE (tenant_id, approval_ref)`, optimistisk samtidighet, seeding og drift, leser mot skriver, importgraf, tenant-RLS, K9-etiketten), alle drept av testene.

`NOT VERIFIED`: ingenting kjørt på NAS eller live; seeding av hele produksjonsmanifestet; konformitet mot den ekte CI0-katalogen; aktiveringsautoritetens ekte signering; samtidighet utover det embedded Postgres viser (to forbindelser mot én instans).

## 13. Forslag (ikke ført; til lead)

Forslag til D-rader (aktørmatrisen, E-klassemappingen, tenant-hash-kjeden, grandfathering, hendelse kun ved ekte tilstandsendring, gap som avledet projeksjon, frosset E3) og Q-rader står i byggerens rapport til lead. Ingen delt dokumentfil (beslutningslogg,
åpne spørsmål, lukkingsmatrise, status) er endret av denne pakken.
