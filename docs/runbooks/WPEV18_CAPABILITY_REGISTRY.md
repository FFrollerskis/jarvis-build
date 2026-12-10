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
| Kanonisk JSON for registerets egen lagring (`canonicalJson`) og ren kopi av portsvar (`plainCopy`) | `modules/capability-registry/src/json.ts` |
| SQL-laget (eneste sted som skriver; `inTenant` er transaksjonsgrensen som oversetter ALLE databasefeil) og lese-implementasjonen | `store.ts` (intern), `reader.ts` |
| Skriving: registrering, overganger, seeding, verifisering | `service.ts` (nås kun via `@jarvis/capability-registry/writer`) |
| Drift mot katalogen | `drift.ts` |
| Skjema, triggere og `capability_registry_verify` | `modules/core/src/db/migrations/284_capability_registry.sql` |
| Hendelsestypen `CapabilityStateChanged` | `packages/contracts/src/event-types.ts` (registrert, eier `ev.capability-registry`) |
| Programindeks-skjerv | `config/program/components/ev.capability-registry.json` |

Pakken har to inngangspunkter: `@jarvis/capability-registry` (lese-flaten: modell, klasseberegning, rene regler, feil, leser, drift) og `@jarvis/capability-registry/writer` (skrive-flaten). HF6 og en senere gateway-hook importerer kun
`@jarvis/contracts`, aldri pakken. Importgraf-vakten (`wpev18-importgraph.test.ts`) lister de ENESTE lovlige importørene; i dag er listene tomme. Vakten feller også de SKJULTE veiene (A-L6; en AST-skanning, en tripwire og ikke et bevis, så review av enhver ny import er
fortsatt siste kontroll): en strengliteral (også en del av en sammensatt streng eller en mal) med pakkenavnet (`@jarvis/capability...`, `capability-registry/...`) eller tabell- og revisjonsnavnene (`capability_registry`) utenfor modulen, med unntak av de listede importørene og fire
fiksturer i navnevaktene (program-indeksen, CI0 og NTB-03; hver med begrunnelse i testen); og beregnet dynamisk lasting (`import(x)`, `require(x)`, `createRequire`) i produksjonskoden (`src`) til appene og til tool-gateway, policy, core og contracts (ingen unntak i dag; en fil i `scripts/` eller `test/` er utenfor).
Modellgatewayens EGEN `capability-registry.ts` (bindestrek og `.ts`) er ikke dette og feller ikke vakten.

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
  `self_modification`, `infisical`) eller en erklært berøringsflate. Navnerommet sammenlignes uten store/små bokstaver og uten `-`/`_`, og et navnerom som BEGYNNER med et av dem er også E3 (`owner-controls`, `Owner_Controls`, `infisical_ops`):
  feiler lukket, et uskyldig navn med samme begynnelse blir også E3 (kan ikke registreres), aldri omvendt. **E3 er en NAVNEBASERT avvisningsliste, ikke en egenskap registeret kan se**: bare de tre navnene (og navn som begynner med dem) er E3. `owner_control` (entall), `self_modify`,
  `infisic`, `vault`, `kms`, `keychain`, `authority`, `policy_engine` og `xowner_controls` er IKKE E3 (E1 hvis fakta sier lesing, ellers den klassen fakta gir): et nytt authority-verktøy med et annet navn må legges i `E3_TOOL_NAMESPACES` (en test pinner listen, og den kan bare vokse).
  Ingen E1-handling i den ekte katalogen har risiko C/D, annen effekt enn lesing, nett, privat eller begrenset sensitivitet eller step-up (uavhengig skanning av alle 478).
- **Avgjort (lederens Q-C):** `docker`, `gce`, `cloudflare`, `langfuse`, `postgres_ops` og `browser` er **E2-eller-lavere** (ikke E3): E3 er kun det som selv er authority, credentials eller selvendring. «E2» betyr her MAKS-klassen i navnerommet, ikke at hver handling er E2 (`postgres_ops` har
  10 E1-handlinger, kun lesing, og 3 E2). `wpev18-seed-real.test.ts` har en INVARIANT-test over de ekte
  registrene (478 handlinger) som pinner nøyaktig hvilke navnerom som er E3 og at de øvrige ikke er det, så en ny handling i et E3-navnerom, eller en E3-handling som flytter seg, gir en rød test.
- **E3 kan aldri registreres og aldri seedes som ACTIVE** (`e3_rejected`, også ved seeding, uavhengig av om det er tenantens første seeding eller ikke): en E3-oppføring i katalogen rapporteres synlig i `SeedReport.rejected` og lagres aldri. Databasens
  backstop og `lifecycle.ts` har regelen for en frosset E3-baseline klar (eneste overgang er avvikling, og kun av eieren), men ingen kodevei skriver en E3-rad. En frosset baseline venter på **eierens signerte forsegling** (EV18c/EV22, DEFERRED, §11).
  E-klassene har paritet med `EvChangeClassSchema` (EV-0-konstitusjonen).
- En skill kan HEVDE en høyere klasse (den vinner) men ikke en lavere (`class_understated`).
- **Klassen utledes på nytt ved aktivering** (B-L2): en overgang til APPROVED og ACTIVE bruker `maks(lagret klasse, klassen utledet av katalogen NÅ)`. En klasse som er hevet siden registreringen (verktøyet ble et slette-verktøy, fikk utgående nett eller
  risiko D) krever dermed eierens signatur, aldri release-pipelinens canary; en klasse som er senket senker aldri den lagrede; et verktøy som er borte fra katalogen er et avslag (`tool_ref_unknown`, fail-closed), og en lagret spesifikasjon som ikke
  lenger er kanonisk feiler lukket (`spec_hash_mismatch`). Revisjonens `capability_class` bærer den effektive risikoen. Driften (§8) bruker samme beregning (`currentClasses`). **Avgjørelsen tas to ganger** (B-L2): først utenfor låsen som en hurtigavvisning (før
  aktiveringsautoriteten spørres og før beviset valideres), så PÅ NYTT under tenantens lås mot katalogen slik den er da. Katalogen kan ha flyttet seg mens kallet ventet på låsen (TOCTOU): en pipeline-aktivering som var E1 ved køens start avvises da med `e2_requires_owner`, et verktøy som
  forsvant gir `tool_ref_unknown`, og revisjonen bærer risikoklassen fra avgjørelsen under låsen. Katalogporten kalles derfor under tenantens lås og en databasetilkobling for APPROVED og ACTIVE: den må være en rask lesing (i minnet); en port som henger holder tenantens skrivelås.
- **Katalogen er inndata** (B-L3, B-L5, B-I2): et duplikat (samme `tool_id.action` to ganger) gir en rekkefølgeavhengig klasse og avvises derfor lukket (`catalog_invalid:duplicate`) ved registrering og aktivering, akkurat som ved seeding (hele katalogen er ugyldig, også når duplikatet gjelder et annet
  verktøy enn skillens); en ugyldig oppføring for en referert handling er `catalog_invalid` (aldri brukt som fakta); en oppføring som ikke er et objekt er `catalog_invalid:shape`; og en port som kaster, avviser eller leverer noe uleselig (en getter som kaster, en funksjon, ikke en liste) gir den lukkede
  `catalog_unavailable` (DX0 `WORKER_INFRA.STATE_UNKNOWN`, aldri portens egen tekst; fail-closed, ingen tilstandsendring, revidert som et avslag). En katalog som er nede stenger IKKE de trygge kantene: SANDBOX, VERIFIED og avvikling bruker ikke katalogen. Driften (`computeDrift`) er en ren rapport og
  har ikke denne regelen (siste oppføring vinner der).
- BEGRENSNING: E3-deteksjonen bygger på erklæring og de lukkede navnerommene. Registeret kan ikke se hva en skill faktisk gjør; den reelle grensen er konstitusjonens beskyttede stier, sandkassen, evalueringen og eierens godkjenning.
  `permissions.scopes` (Jarvis' egne scope-etiketter) påvirker ALDRI klassen i dag (orakeltest); de må få det når en gateway begynner å bruke dem.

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
  (**aktøren er det kalleren oppgir**; registeret har ingen eierliste, og en eksportert `DenyAllAuthority` finnes ikke: en manglende port gir `approval_rejected`); for APPROVED og eierens ACTIVE bevises det av den signerte godkjenningen (§5).
  **Bevis er selvrapportert**: `run_ref`, `canary_ref` og eval-`run_ref` er pekere som ikke er bundet til skill eller versjon (samme ref kan brukes av to skills), og `eval_suite_ref` er selvdeklarert i spesifikasjonen uten tillatelsesliste.
  Dette er EV18b-temaer (oppdagelse, prototype, evaluering) og står under NOT VERIFIED (§12).
- Tjenesten sjekker i denne rekkefølgen, og hver avvisning har en lukket årsak og en stabil DX0-kode (`errors.ts`; ingen ny kode er innført): idempotens, finnes skill og versjon, ferskt hode (`expected_prev_hash`), kant/aktør/klasse (for APPROVED og ACTIVE
  på nytt med den effektive klassen, §3), godkjenning eller bevis, så i én transaksjon under tenantens advisory-lås: alt på nytt mot databasens egen tilstand (godkjenningens utløp også), engangsbruk, avvikling av forrige ACTIVE, innsetting og revisjon.
  Et avslått forsøk revideres også (`capability_registry.transition_denied`, og `capability_registry.register_denied` for en avvist registrering: E3, senket klasse, ukjent verktøy, reservert slug eller nøkkel, ugyldig spesifikasjon, ugyldig eller utilgjengelig katalog). Unntak: en ugyldig tenant-id
  (`tenant_invalid`) revideres ikke (raden ville bært verdien), og en avvist SEEDING (`catalog_empty`, `catalog_invalid`, `catalog_unavailable`, `no_seedable`) gir kun feilen til den som kaller (plattformen); seeding har ingen avslagsrevisjon i dag.
  Revisjonen av et avslag inneholder KUN faste koder og skannede refs: hvert felt en kaller har bestemt (`task_id`, `session_id`, person, aktørreferanse, kilde) skannes av hemmelighetsskanneren og erstattes med den faste verdien `redacted` ved funn,
  og slug, spesifikasjon og verktøyreferanser står aldri i en avslagsrevisjon.
- **Idempotens** (`idempotency_key`, unik per tenant): en gjentakelse gir den lagrede raden og aldri en ny rad, men KUN for den samme handlingen. En overgang må ha samme skill, versjon, måltilstand og aktør (og samme `approval_ref` når den oppgis);
  en registrering må ha samme versjon, aktør, spesifikasjon (hash) og skill (slug for en ny skill, id for en ny versjon) og får de LAGREDE klassene tilbake (aldri regnet på nytt mot en katalog som kan ha flyttet seg). Alt annet gir `idempotency_conflict`.
  **Nøkkelen slås opp FØRST, uten katalogen** (A-L5, som for en overgang): en replay av en registrering gir den lagrede raden også etter at verktøyet er fjernet, klassen er hevet eller katalogen er nede (ingen `tool_ref_unknown`, ingen avslagsrevisjon), og oppslaget gjentas under låsen
  så to identiske, samtidige kall gir nøyaktig én rad og én replay. En NY registrering (ny nøkkel) bruker alltid katalogen.
  En gjentakelse av en overgang sender hendelsen (og avviklingen av forrige ACTIVE, hvis det var en) på nytt, idempotent via `dedupe_key = entry_hash` (B-L8): reparasjonsstien etter en utboks som feilet er å kalle på nytt med samme nøkkel. **For eierens aktivering må gjentakelsen bruke samme
  `approval_ref`** (en annen ref gir `idempotency_conflict`; en utelatt ref passerer, B-I7). En replay krever også samme aktør-TYPE og aktør-ref (to tjenestetyper kan dele `service:`-ref; B-L5/S28), og `transition()` med en registreringsnøkkel og `to_state: DISCOVERED` gir `replayed: true`
  uten hendelse (opprettelsen har ingen forrige tilstand; B-L5/S22).
- **Tenant-id valideres ved inngangen** (A-L4/B-I6): samme alfabet som `tenant_id` i EventEnvelope v2 (`CORRELATION_ID_FORMAT`: bokstaver, tall og `. _ : -`, 1-128 tegn) og aldri en hemmelighetsformet verdi (hemmelighetsskanneren). En ugyldig id gir den lukkede `tenant_invalid` FØR noe annet skjer: ingen
  database, katalog, port eller hendelse røres, og INGEN avslagsrevisjon skrives (en revisjonsrad ville bært verdien; `audit_events.tenant_id` har ingen fremmednøkkel). Det gjelder alle skrivende innganger og `verifyChain`; bindingen og gjennomgangsforespørselen i kontraktene har samme alfabet.
  En velformet, men ukjent tenant gir en lukket databasefeil (`store_error:23503`, ingen tekst), og avslagsrevisjonen skrives for den (en kjent, avgrenset rest: `audit_events` har ingen fremmednøkkel).
- **Nøkkelrommet er delt** (A-L1/B-L6): `sup.` (avvikling av forrige ACTIVE: `sup.` + 40 tegn av SHA-256 av kallerens nøkkel, så en lang nøkkel aldri sprenger lengdegrensen), `seed.` (seeding) og `drift.` (gjennomgangsforespørsler fra drift) er REGISTERETS
  prefikser. En kaller kan aldri sende en nøkkel med et av dem (`key_reserved`, revidert): en forhåndsbrukt nøkkel kunne ellers blokkert en aktivering eller avbrutt en seeding varig, siden loggen er append-only. For `requestReview` gjelder `sup.` og `seed.`
  alltid, mens `drift.` (drift-hjelperens avledede nøkler) er lov for alle aktører unntatt læringsprojeksjonen.
- **`requestReview`** (A-L2/B-L7): samme nøkkel med NØYAKTIG samme forespørsel (skill, versjon, aktør, grunn, bevis-ref) er en replay (ingen ny rad, samme `request_id`); samme nøkkel med en annen forespørsel er `idempotency_conflict` (aldri en stille svelging
  som kunne undertrykt et varsel). Typen må henge sammen med referansen (eier `user:`, resten `service:`). Aktøren er KALLERENS påstand (leseflaten har ingen identitet): en forespørsel er ikke en overgang, og en konsument må sende tenant og aktør fra
  verifisert identitet.

## 5. Godkjenning (porten `ActivationAuthorityPort`)

Registeret krever en injisert port som VERIFISERER en godkjenning (`verify(ref, expected)`); den forbruker ingenting. Registeret STOLER IKKE på svaret: hvert felt sammenlignes på nytt mot det som venter.

- **Bundet** til (tenant, `ev_capability_id`, versjon, `spec_hash`, måltilstand APPROVED eller ACTIVE). En godkjenning for en annen versjon, hash, tenant eller måltilstand avvises.
- **Godkjenneren** må være eieren (`approver_kind = owner`) og være den samme som aktøren (en pipeline kan ikke bære en annens godkjenning).
- **Utløp**: levetid over 5 minutter avvises, utstedt mer enn 30 sekunder frem i tid avvises, utløpt avvises (utløpstidspunktet er eksklusivt). Klokken er injisert. Utløpet kontrolleres på NYTT under tenant-låsen (en godkjenning som utløper mens
  kallet venter på låsen avvises som `approval_expired` uten å brukes opp; pinnet av en test som holder låsen fra en annen forbindelse og flytter klokken).
- **Engangsbruk** håndheves av registeret selv: `UNIQUE (tenant_id, approval_ref)` (en avvist overgang bruker ikke opp godkjenningen; samme ref samtidig på to ulike skills gir nøyaktig én vinner).
- **Porten får en FROSSET KOPI av bindingen** (B-L1, fiksrunde 2): registeret sender `Object.freeze({...expected})` og sammenligner svaret mot sin EGEN binding, som porten aldri ser. En port som (feilaktig eller ondsinnet) skriver over argumentet kaster i streng modus (`approval_rejected:unavailable`),
  og svelges feilen, avvises svaret mot den private bindingen (`approval_binding_mismatch`); aldri en annen skills godkjenning godtatt. Bindingen har kun strengfelt, så en grunn frysing er nok.
- **Portens svar er INNDATA, ikke en godkjenning** (B-L1): svaret kopieres først til en ren kopi av EGNE dataegenskaper (en getter leses nøyaktig én gang; felt som bare arves fra en prototype og en `__proto__`-nøkkel følger ikke med), og kopien parses
  STRENGT (`ok` er den boolske `true` med en komplett godkjenning, eller den boolske `false` med en årsak fra det lukkede ordforrådet; ingen ekstra felt). Alt annet er et strukturert, revidert avslag: `undefined`, `null`, `ok: "false"` (en sann streng),
  ekstra felt, feil typer, en getter som kaster eller endrer verdi, en `__proto__`-nøkkel gir `approval_rejected:malformed`, og en port som kaster gir `approval_rejected:unavailable` (feilens tekst gjengis aldri). Portens egen fritekst-årsak ekkoes aldri
  (kun ord fra ordforrådet, ellers `malformed`). Både utenfor og under låsen sammenlignes HVERT felt på nytt mot det som venter, fra samme kopi.
- Beviset for en godkjenningskant bygges av registeret (ikke av kalleren) fra den verifiserte godkjenningen.
- Porten er IKKE bygd her: den kobles ved EV18c/EV22 (Policy Gateway og owner-controls med enhetssignert step-up). Tester bruker en fake som aldri sammenligner bindingen selv. En tilbakekalt godkjenning etter `verify` respekteres ikke under låsen
  (ett `verify`-kall per overgang; designvalg, vinduet er ventetiden på låsen), mens utløpet re-sjekkes. `release_pipeline`, `canary_ref` og eval-/sandkasse-refs er selvrapportert (§4).
- **`authority.verify` har INGEN tidsavbrudd** (B-I1, uendret): en port som aldri svarer henger det ene kallet for alltid, men verken en databasetilkobling eller en advisory-lås holdes mens porten kalles (pinnet av `wpev18-fix2-authority.test.ts`: aktive klienter = 0, ingen lås, andre overganger går). EV18c bør injisere et tak.

## 6. Skjema, hash-kjede og verifisering (K4/K5)

- **Hash-kjede per tenant**: en BEFORE INSERT-trigger tar en advisory-lås per tenant og setter `seq` (1, 2, 3 ... uten hull), `prev_hash`, `spec_hash`, `at` (databasens klokke) og `entry_hash`. Kallere kan ikke velge rekkefølge, tid eller hash.
  `entry_hash` = SHA-256 over (prev_hash, tenant, seq, skill, versjon, fra, til, aktørtype, aktør, kilde, task_id, session_id, spec_hash, approval_ref, idempotensnøkkel, bevis, tidspunkt) **og tilstanden i skill- og versjonsraden på overgangstidspunktet**
  (slug, origin, skillens og versjonens opprettelsestid, risikoklasse, AKTIVERINGSKLASSE, eval-suite-id og -digest) med US (0x1f) som feltskille (A-M1). Før dette lå klassen utenfor hashen: en stille endring E2 til E1 av en som kan omgå triggerne ga `verify` = NULL
  i SQL og TypeScript, og `release_pipeline` kunne aktivere uten eierens signatur. Nå bryter en endring av noen av de åtte feltene i skill- eller versjonsraden hashen til ALLE versjonens overgangsrader, også når raden er byttet mot en annen skills.
  Formelen er speilet i TypeScript (`capabilityChainHash`/`verifyCapabilityChain`) med paritetstest mot SQL over hvert felt for seg og 400 tilfeldige kombinasjoner. `transitionsSince` bærer samme tilstand i `bound` (+ `capabilityChainRowOfView`), så en konsument
  kan verifisere en side uten databasen og se en endret klasse. Ingen reomregning av eksisterende kjeder var nødvendig (migrasjonen er rettet på stedet; ingen data finnes).
- **`capability_registry_verify(tenant)`** regner kjeden på nytt over de LEVENDE skill- og versjonsradene (en manglende rad er et brudd ved overgangens egen `seq`; også at overgangens `spec_hash` stemmer med versjonen og at versjonens tekst stemmer med hashen)
  og gir første ødelagte `seq`. Funksjonen krever riktig tenant-kontekst for en rolle under RLS. `CapabilityLifecycleService.verifyChain` kjører SQL-verifiseringen, TypeScript-verifiseringen (venstrejoin i eksporten, så den peker på SAMME `seq`) og en kontroll
  av at hver lagret spesifikasjon er nøyaktig kanonisk, og rapporterer alle tre; `ok` krever at alle tre er rene (`chainIsIntact`).
- **De defensive kontrollene er IKKE ekvivalente** (A-L1; i fiksrunde 1 ble de kalt ekvivalente, og det var feil): `skill_slug IS NULL` og `version_spec IS NULL` i `capability_registry_verify` og reserveverdiene i `boundOf` (TypeScript) er overflødige for en kjede som IKKE er rehashet (en manglende rad
  gir en annen hash), men for en kjede som er rehashet etter at en skill- eller versjonsrad er slettet er de den ENE kontrollen som slår ut: uten NULL-kontrollene regner SQL-verify den samme tomme strengen som rehashen brukte og svarer «intakt», og uten `?? ""` i `boundOf` regner TypeScript med versjonens
  egen hash. Pinnet av `wpev18-chain-bound` (F0-F3 med SQL-formelens og TypeScript-speilets rehash, og F1b/F2b/F2c/F1c gjennom `verifyChain`).
- **Format-CHECK også på overgangsraden** (A-I2): `capability_registry_transitions_id_ck` og `_version_ck` speiler skill- og versjonsraden, så injektiviteten av hash-teksten (US-skilletegn mellom feltene) ikke hviler på fremmednøklene alene (en administrator som slår av triggerne slår også av dem).
- **Triggerne er `ENABLE` (origin), ikke `ENABLE ALWAYS`** (A-I3): med `session_replication_role = replica` hopper en bruker som har rett til det over triggerne (append-only-vaktene også) og fremmednøklene; slik kan en administrator tukle, og slik tukler testene. Konsekvensen for backup og restore står i §11.
- **`exportChain`/`verifyChain` er ubegrenset i minnet** (A-I4; ca. 3,3 KB per rad, så 1 million rader er ca. 3 GB): kontrakten støtter allerede sidevis verifisering (`start`); sidevis `verifyChain` er EV18c-arbeid.
- **En utviklingsdatabase som har den første versjonen av 284 (`acd22a65`, hash med 17 argumenter) gir `migration_checksum_mismatch`** ved neste `runMigrations` (høylytt; skjemaet er uendret): opprett den på nytt. Migrasjonen er rettet på stedet to ganger (fiksrunde 1: hash over skill- og versjonstilstand;
  fiksrunde 2: format-CHECK på overgangsraden). Ingen flettet database har en eldre 284.
- **Databasen er siste skanse** (kodevakten er primær): `capability_registry_edge_rule` speiler `assessEdge` (uttømmende paritetstest: 1512 kombinasjoner), bevisskravet per kant, `approval_ref` påkrevd for APPROVED og eierens ACTIVE, maks én ACTIVE, spesifikasjonens
  hash og eval-suite-paret. Alle funksjoner har pinnet `search_path` (SHADOW1) og er merket for MC8a (`-- jarvis-class:`). Backstoppen er SVAKERE enn koden på: eierreferansen (`owner` med `service:`-ref godtas), versjonsrekkefølgen (en lavere versjon etter en høyere),
  spesifikasjonens form (`{}` godtas), forfalsket `created_at`, og at forseglingen og «E3 kun seedet» kun er TypeScript-håndhevet (en kaller med fri SQL kan sette `origin = 'grandfathered'` + `system_seed` + E3). `capability_registry_review_requests` er ikke kjedet.
- **Tamper-testene** (`wpev18-chain-bound.test.ts`, `wpev18-db-backstop.test.ts`, `wpev18-review-killers.test.ts`) viser at en endring som superbruker (med triggerne omgått) oppdages av BÅDE SQL- og TypeScript-verifiseringen ved SAMME `seq`: 17 typer endring av skill- eller
  versjonsraden (hvert nytt felt for seg: slug, origin, begge opprettelsestider, risiko, aktiveringsklasse til E1/E2/E3, eval-id og -digest; en slettet skill- eller versjonsrad; en omdøpt versjon; en konsistent omskrevet spesifikasjon; klasser og slugs BYTTET mellom to skills)
  pluss de eldre typene (endret overgangsrad, hull, feil prev_hash, endret spesifikasjonstekst), og det samme end-to-end-scenarioet (E2 nedgradert til E1: kjeden er brutt OG aktiveringen avvises likevel fordi klassen utledes på nytt).
- **Det som FORTSATT ikke oppdages (NOT VERIFIED, dokumentert og testet som slikt)**: (1) et kuttet HALE (siste rader slettet) er en gyldig, kortere kjede uten et eksternt sjekkpunkt (HF3 MC13b/D-MC-31 er neste slice); en konsument som holder forrige hode oppdager tilbakerulling (`transitionsSince` gir hodet);
  (2) en databaseadministrator som deaktiverer triggerne OG regner om hele kjeden (alle `entry_hash`) kan skrive om historikken; (3) databasen kan IKKE verifisere godkjenningens signatur: en skriver med fri SQL kan sette inn en påstått `approval_ref` (samme tillitsnivå som `audit_events`);
  (4) tilbakekalling av en godkjenning etter `verify` (§5). Teksten til en spesifikasjon er ikke med i hashen (kun `spec_hash`, som verify sammenligner mot teksten); en konsument ser derfor ikke tekstendringer i en side av `transitionsSince`, mens SQL- og `verifyChain`-kontrollene gjør det.

## 7. Lese-flaten (K6) og hendelsen (K7)

`CapabilityRegistryReader` har en LUKKET liste metoder (pinnet av en test), og ingen av dem flytter en tilstand: `get`, `list` (paginert på `ev_capability_id`), `stateOf` (virksom versjon: den aktive, ellers den høyeste), `head`,
`transitionsSince(tenant, seq)` (den monotone, kjedede strømmen HF6 poller; en konsument kan verifisere en side med `verifyCapabilityChain`) og `requestReview` (legger kun en forespørsel i `capability_registry_review_requests`, idempotent).

- **Revisjon**: hver overgang skriver `audit_events` (`writeAudit`, merket person, tenant, kilde, `task_id`, `session_id`) i SAMME transaksjon.
- **Hendelsen `CapabilityStateChanged`** (HF6 App B: `ev_capability_id`, forrige og ny tilstand, versjon, policy-refs) sendes ETTER commit som en **EventEnvelope v2** via DX1s `appendEventV2` (`dedupe_key = entry_hash`, `trust_level = internal`, `source_system =
  ev.capability-registry`, `task_id`/`session_id` fra innkallingen, `occurred_at` = radens databasetid). Den sendes KUN ved en ekte tilstandsendring (opprettelse og seeding har ingen forrige tilstand og leses via `transitionsSince`). En utboks som feiler endrer
  ikke overgangen: den er committet og rapportert (kun feilklassen), og `transitionsSince` er alltid den autoritative strømmen. Hendelsen er en VARSEL; en konsument må behandle `transitionsSince` som sannhet (`EVENT_TYPE_REGISTRY` pinner ikke nyttelastens
  form: den parses strengt kun i `publish()`, og registeret håndhever ikke at produsenten er eieren). DEFERRED: samme-transaksjon-utboks via DX1.
- **Konformitet mot HF6-konsumenten (CI0) er bevist mot den EKTE koden** (`wpev18-events.test.ts`): tjenesten skriver hendelsen, `consumeEvents` leverer den, og CI0s faktiske `parseCiEventFromEnvelope` (`CI_EVENT_CATALOG`) aksepterer den for alle fem
  bevistyper (sandkasse, eval, godkjenning, canary, avvikling) og for eierens ACTIVE. Versjonen står i hendelsen som `v` + semver (`capabilityEventVersion`): CI0 avviser en `capability_version` med sju siffer eller flere uten bokstav (`numeric_only`, f.eks.
  `12.34.567`), og `v`-prefikset gjør at hele semver-rommet passerer (egenskapstest med fast frø over 600+ versjoner). CI0s kode og tester er IKKE endret. `task_id`/`session_id` avvises ved inngangen når CI0 ville forkastet dem (URL, personlig kategori som
  `email:`, rene tall; `capabilityTraceRefProblem`, paritet mot CI0s `refProblem` pinnet av et korpus), i stedet for å sende en hendelse konsumenten må forkaste. En hendelse som feilet første gang sendes på nytt ved en gjentakelse med samme nøkkel (B-L8).
- Atferdsendring på flagg-AV-stien (til reviewer): registreringen av `CapabilityStateChanged` i `EVENT_TYPE_REGISTRY` gjør at v2-utboksen nå aksepterer typen (den var ukjent). Dormant: ingenting skriver den uten at registeret er koblet.
- Konsumentverifisering av en `transitionsSince`-side re-kanoniserer `evidence` (`canonicalStringify`): det virker for rader skrevet av registeret, men en rå skriver kan lagre ikke-kanonisk, gyldig JSON (databasen godtar enhver gyldig tekst, og hashen er over teksten), og
  da gir konsumentens verifisering et falskt brudd mens SQL- og TypeScript-verifiseringen i modulen (som leser teksten) er enige. Teksten eksponeres ikke i visningen.
- Leseflaten tar `tenantId` som PARAMETER (ikke fra identitet; RLS beskytter bare mot feil kontekst) og har ingen tak på antall skills, versjoner eller forespørsler per tenant: en konsument (HF6/EV18c) må sende tenant fra verifisert identitet.

## 8. Seeding og drift (K8)

- `seedBaseline(tenant)` tar katalogen **kun** fra den konstruktør-injiserte `CapabilityCatalogPort` (DATA fra verktøymanifestet, `CONNECTOR_REGISTRY` og SDK-manifestene; modulen importerer dem aldri) og lager ÉN grandfathered skill per `(tool_id, action)`, direkte ACTIVE via
  `system_seed` med baseline-digesten som bevis. Inndataene er strenge: en ekstra `catalog`-, `entries`- eller `allowE3`-nøkkel avvises, så en kaller kan ikke gi en annen katalog (B-M2). Seeding er skrive-flaten (`/writer`) og er ikke nåbar fra lese-flaten (importgraf-vakten og eksportlisten pinner det).
  Seedingen er **idempotent**: samme katalog gir ingen nye rader, og en avviklet seedet skill gjenoppstår ikke. Dedupe skjer på VERKTØYREFERANSEN, ikke på navnet (A-L5): en skill med slug `tool.action` er verktøyets egen bare hvis en av versjonene peker på nøyaktig det verktøyet; en annen skill
  som har tatt navnet er en synlig konflikt (`slug_taken` i `rejected`), og mens verktøyet finnes i katalogen kan ingen annen skill ta navnet (`slug_reserved`).
- **E3 seedes aldri som ACTIVE** (B-M2, se §3): en E3-oppføring rapporteres i `rejected` (`e3_rejected`) hver gang, uavhengig av tenantens første seeding. **Forslag til beslutning (Q-F, til lead):** seeding er en bootstrap som kun eieren kan sette i gang, og først etter en
  eier-signert forsegling av baselinen bundet til tenant og katalog-digest (engangs), via aktiveringsporten. Denne forseglingen er DEFERRED til EV18c/EV22; inntil da er seeding en skrive-flate uten tilkobling, og en frosset E3-baseline finnes ikke.
- **«Forseglet» betyr i kode KUN dette** (B-L4): tenanten har minst én `grandfathered` skill (`hasGrandfathered`; `SeedReport.sealed_before`). Det finnes ingen egen markør, ingen signatur og ingen skjemaendring. Etter at den finnes blir NYE katalogoppføringer registrert som `DISCOVERED`
  (aldri ACTIVE) av `discovery`-aktøren, og en gjentatt seeding gir ingen nye rader. Fordi «forseglet» er avledet av at noe ble seedet, avvises en første seeding der INGENTING kan seedes (alt avvist, f.eks. en katalog med kun E3-verktøy, eller alle navn tatt av andre skills) som `catalog_invalid:no_seedable`
  uten rader (ellers ville tenanten stått uforseglet og en senere seeding med en annen katalog gitt ACTIVE uten at noen har signert). Feilen går til den som kaller (plattformen); en senere seeding der noe kan seedes er da den første. **Eierens signerte forsegling er DEFERRED** (EV18c/EV22; §11): inntil da er
  seeding en skrive-flate uten tilkobling, og «første seeding forsegler» er en driftsregel, ikke en håndhevd eierbeslutning.
- D-41-gap fra connector-manifestene (`d41_audit.gaps`) føres som `capability_gaps` i rapporten: DEFERRED/PARTIAL, synlig og aldri stille utelatt (en avledet projeksjon, ikke lagret). Av 58 connectorer i `CONNECTOR_REGISTRY` har KUN 3 et fullt manifest med `d41_audit` (github 9, cloudflare 8, stripe 5 = 22 gap);
  de 55 øvrige har ingen `d41_audit`-data og er **UKJENT** (ikke «ingen gap»). `capability_gaps` er ikke en fullstendighetsgaranti.
- `detectDrift(leser, tenant, katalog)` melder, synlig og aldri stille: `tool_missing`, `class_raised`, `class_lowered`, `spec_unreadable` og `unregistered_tool` (med utledet klasse, også for E3-verktøy, som av design aldri registreres og derfor alltid står som `unregistered_tool`).
  Drift endrer ingenting; `reviewRequestsForDrift` bygger gjennomgangsforespørsler (idempotente, `drift.`-nøkler).
- Fixturen mot de EKTE registrene (`test/support/real-catalog.ts`) gir 478 handlinger i 64 navnerom (E1: 85, E2: 387, E3: 6 = `infisical.*`; risiko A 248, B 141, C 55, D 34) og 22 D-41-gap; seedingen gir nøyaktig 472 skills (478 minus de 6 E3-handlingene, som avvises synlig), og drift mot
  den samme katalogen viser kun de 6 varige E3-verktøyene som `unregistered_tool`. `owner_controls.*` og `self_modification.*` (også E3) ligger utenfor `productionConnectorDefinitions()` og er derfor ikke med i fixturen (NOT VERIFIED mot hele produksjonsmanifestet; det kobles i EV18c).
  En uvanlig slug i katalogen (f.eks. dobbel understrek) stopper hele seedingen (`catalog_invalid`): bevisst, fail-closed.

## 9. Sikkerhetsflater (til reviewer)

- Registeret er et kontrollplan uten utførelse: det kaller ingen leverandør, ingen modell og ingen verktøy, og leser ikke klokken, miljøvariabler, filsystemet eller nettverket selv (vakt (c), `wpev18-tripwires.test.ts`).
- Ubetrodd innhold er data (regel 7): hvert felt har et låst format (ingen fritekst); hemmelighetsskanneren (`scanStructuredForSecrets`, SEC2) kjøres over ALT en kaller bestemmer (spesifikasjon, bevis, slug, aktør, kilde, task-id, nøkler) FØR lagring, og et funn
  AVVISER innsettingen (aldri redigering: en kanonisk, hashet tekst kan ikke endres).
- Databasefeil gjengis aldri, verken ved skriving eller lesing (A-L3): HVER transaksjonsgrense i tjenesten og leseren går gjennom `inTenant`, som oversetter en trigger-avvisning (`capability_registry:<årsak>`) eller en kjent begrensning til den lukkede årsaken og alt annet til
  `store_error:<SQLSTATE>` (kun de fem tegnene, store bokstaver og tall; en Node-kode som `ECONNREFUSED` eller en annen form blir `store_error:unknown`; aldri databasens tekst, constraint-navn eller verdier). En feil UTEN `code`-streng er en programmeringsfeil, ikke en databasefeil, og maskeres ikke:
  den kommer høylytt frem. En test lar den n-te tilkoblingen feile i hver grense (tjeneste og leser), og en annen tar `SELECT` fra runtime-rollen.
- Kanonisk JSON for registerets egen lagring (spesifikasjon, bevis, baseline-digest, drift-nøkkel) lages av en LOKAL funksjon (`canonicalJson`): `undefined` utelates som i `JSON.stringify` (aldri teksten `undefined`, som ikke er gyldig JSON og ga ulik hash i TypeScript og SQL),
  og funksjoner, symboler, `bigint` og ikke-endelige tall avvises. For definerte verdier er den byte-lik `canonicalStringify` i kontraktene, som er bevisst IKKE endret: den er pinnet uendret (`request-digest.ts`) fordi signerte godkjenninger og lagrede hasher bygger på den.
  Forbedringen av den delte funksjonen (`undefined`-sikker) er en egen, synlig beslutning for eieren av `core.contracts`.
- Tenant-isolasjon: RLS FORCE, tenant-låsen tas først i hver skrivende transaksjon (også i seeding), og en annen tenant ser ikke og kan ikke flytte en skill. `capability_registry_lock(tenant)` kan kalles for en annen tenant, men det gjelder alle advisory-lås-brukere i kodebasen
  (det innebygde `pg_advisory_xact_lock` gir samme blokkering): et ikke-kryptografisk 64-bit hash, kollisjon er DoS, ikke lekkasje; ikke et register-spesifikt hull.
- Design som er bevisst, og som en konsument/EV18c må kjenne: `release_pipeline` kan avvikle en eier-aktivert E2 uten eier (avvikling er alltid trygg); en eier-signert aktivering av en ny versjon avvikler implisitt forrige ACTIVE uten at bindingen nevner det; `registerVersion`
  krever ingen kontinuitet i `tool_refs` (en ny versjon kan ha urelaterte verktøy, klassen utledes på nytt for den); `transition()` gir `replayed: true` for en registreringsnøkkel med `to_state: DISCOVERED`; en replay sammenligner ikke beviset. EV18c må slå opp klasse
  og verktøy via VERKTØYREFERANSEN (`tool_id` + `action`), aldri via slug (en slug er en etikett).
- Skrive-API-et er ikke på lese-flaten; `modules/{tool-gateway,policy,core}` og `packages/contracts` importerer aldri pakken; ingen annen tabell eller modul har et skill-register (PGA-regelen `single-capability-registry` er uendret).
- `modules/capability-registry/src` importerer kun `@jarvis/contracts`, `@jarvis/core`, `zod`, `node:crypto` og typer fra `pg`.

## 10. Rollback, drift og eierhandlinger

- **Rollback**: forover-only migrasjon (284, rettet på stedet i fiksrunde 1 og 2 fordi den ikke er rullet ut noe sted og tabellene er tomme: ingen ny migrasjon og ingen reomregning); ingen DROP/RENAME/DELETE. Registeret er ikke koblet til noen kjøretid og har ingen flagg, så en feil kan ikke nå produksjon:
  fjern ingenting, ikke koble. Tabellene er tomme til noe kobler registeret; eldre kode ignorerer dem.
- **Erasure (gjeld, `APPEND_ONLY_EVIDENCE` i d395)**: registertabellene har fremmednøkkel mot `tenants` uten cascade og append-only-triggere: `DELETE FROM tenants` blokkeres (23503), og det finnes ingen støttet slettevei. Kategorien stemmer; en slettevei må avgjøres før registeret kobles.
- **Eierhandlinger**: ingenting aktiveres uten eierens signerte godkjenning (E2 og APPROVED) eller en release-pipeline med canary (kun E1). Eieren må i EV18c velge hvilken signeringsvei som brukes og ta stilling til om seedingen skal kjøres per tenant.
- **Ingen handling kreves nå**: ingen host- eller NAS-handling, ingen secret, ingen betaling.

## 11. Hva som er DEFERRED (ikke bygd her)

- EV18b: oppdagelse og prototype i sandkasse (venter EV-3, EV-6 og I2). EV18c: gateway-hook (kun registrerte ACTIVE skills kan kalles for nye skills; venter T1 og AUTH2a/b; flagg `JARVIS_EV_SKILL_GATE`).
- Aktiveringsautoritetens ekte implementasjon (EV18c/EV22), kontrollsenter-visning (EV-22/EV-23), samme-transaksjon-utboks (DX1), eksternt sjekkpunkt for hale-kutt (MC13b).
- **Eierens signerte forsegling av baselinen** (EV18c/EV22): seeding som bootstrap kun etter en eier-signert forsegling bundet til tenant og katalog-digest (engangs), via aktiveringsporten. Først da kan en frosset E3-baseline (eneste overgang: avvikling av eieren) finnes; til da seedes E3 aldri (§3, §8).
- **Logisk backup og restore av registeret (A-L7; DEFERRED, dormant nå):** de fire tabellene står IKKE i `TIER1_TABLES` (`modules/watchdog/src/backup.ts`), så en logisk backup som kobles mister hele registeret og kjeden STILLE. `backup.ts` er ikke endret her (utenfor pakken). Før backup kobles trengs
  (1) tabellene i listen, i fremmednøkkelrekkefølge (skills, versions, transitions, review_requests), og (2) en restore-test som viser at `capability_registry_verify` er NULL og `verifyChain` er `ok` etter restore. Triggerne er `ENABLE` (origin), ikke `ENABLE ALWAYS` (§6), og det avgjør restoren:
  en vanlig innsetting (`BackupService.restore` uten replica-modus) kjører BEFORE INSERT-triggeren, som setter `seq`, `prev_hash`, `at` og `entry_hash` på nytt (kjeden verifiserer, men er en ANNEN kjede, med nye tidspunkt og hasher, så en konsument som holder forrige hode ikke lenger kan oppdage tilbakerulling),
  mens `session_replication_role = replica` hopper over triggerne OG fremmednøklene og bevarer de lagrede `seq`, hasher og tidspunkt (og krever at radene settes inn i en rekkefølge og med et sett kolonner som restoren selv må sikre). Hvilken vei som velges avklares ved koblingen, med testen.
- Seeding av hele produksjonsmanifestet (inkl. `owner_controls.*` og `self_modification.*`) mot en ekte tenant: ikke kjørt.
- Sidevis `verifyChain` (grensen på minnebruk, §6) og et tidsavbrudd på `authority.verify` (§5): EV18c.
- En standard deny-all-port (`DenyAllAuthority`) og en tillatelsesliste for eval-suiter og bevisreferanser (bevis er selvrapportert, §4): EV18b/EV18c.

## 12. Tester og NOT VERIFIED

Alle tester kjører mot ekte embedded Postgres 16 som runtime-rollen (`jarvis_ev18`, medlem av `jarvis_app`, NOSUPERUSER, NOBYPASSRLS); superbruker brukes kun til å så og til å tukle. Kjør som OS-bruker `postgres`:
`pnpm exec vitest run --maxWorkers=2 modules/capability-registry/test`.

- Enhet og orakel: `skill` (47; også grensen på nøyaktig 32768 byte), `risk` (68; fast seed), `lifecycle` (62; uavhengig orakel over 2268 kombinasjoner, strengt portsvar, `ActivationVerdictSchema`), `errors` (7), `drift` (16).
- Database: `wpev18-db-schema` (11), `wpev18-db-backstop` (37; trigger-matrise, tamper, format-CHECK på overgangsraden), `wpev18-service-register` (28), `wpev18-service-transition` (59; samtidighet, godkjenning, idempotens, replay-republisering), `wpev18-reader` (22),
  `wpev18-seed-drift` (29; også 510 skills over listetaket), `wpev18-seed-real` (19; de ekte registrene, invarianter), `wpev18-events` (13; ekte CI0-parser), `wpev18-chain-bound` (70; hash-paritet TS=SQL over hvert felt, tamper, rehashet kjede, ende-til-ende, konsument),
  `wpev18-fix1-authority` (38; strengt portsvar, ny utledning av klasse, utløp under låsen), `wpev18-fix1-hygiene` (88; nøkkelrom, `requestReview`, avslagsrevisjon, `canonicalJson`, databasefeil, seeding, inngangsvakt),
  `wpev18-review-killers` (21; reviewernes drepende tester overtatt, inkl. CHECK-grenser).
- Fiksrunde 2: `wpev18-fix2-tenant` (162; tenant-validering uten å røre database, katalog eller port), `wpev18-fix2-authority` (13; frosset binding, klasse under låsen med kø på låsen, hurtigavvisning, en port som henger), `wpev18-fix2-catalog` (39; duplikater, ugyldig oppføring, port som kaster, `no_seedable`),
  `wpev18-fix2-replay` (11; replay før katalogen, samtidige kall, S22/S28), `wpev18-fix2-store` (42; SQLSTATE-format, `inTenant`, hver transaksjonsgrense feiler på tur, lesing uten `SELECT`).
- Vakter: `wpev18-importgraph` (40; inkl. skjulte veier inn og de sju mutantfilene fra delta-reviewen) og `wpev18-tripwires` (19; vaktene (a)-(f)).
- Totalt 24 filer og 961 tester.
- **Mutasjonsbevis** (byggerens verktøy, utenfor repoet; én mutant om gangen med byte-lik gjenoppretting og journal mot en restart; en mutant som overlever HELE modulen er enten drept av en ny test eller forklart som ekvivalent under). Fiksrunde 1: 147 eldre og 176 nye mutanter (323; kanttabell, aktør per kant,
  bevis per kant, godkjenningens binding, replay og utløp, klasseberegning, maks én ACTIVE, hash TS mot SQL, trigger-backstop, `UNIQUE (tenant_id, approval_ref)`, optimistisk samtidighet, seeding og drift, leser mot skriver, importgraf, tenant-RLS, K9-etiketten, hash-dekning for hvert felt, portvalidering og `plainCopy`,
  nøkkelprefikser, `requestReview`, avslagsrevisjon, `canonicalJson`, databasefeilmapping, hendelsene og CI0-konformans, E3-navnerom, drift, kjedens `ok`). **Fiksrunde 2: 97 NYE mutanter mot rundens kodeveier** (tenant-validering 11; frosset binding og klassen under låsen 10; katalog 18; replay 9; hver transaksjonsgrense 14
  og SQLSTATE-format og `inTenant` 9; importgraf-vakten 18; CHECK på overgangsraden 8), reviewernes overlevere i bokstavelig form (A: SQL16/SQL17 og de ekvivalente SQL18/TRG01; B: S22, S28, S33, S35 og den ekvivalente S32; A: HS11, HS12, S53, ST09 og ST03 fra de eldre listene) og de 227 eldre mutantene som berører endret kode (service,
  store, leser, kontrakter, migrasjon 284, barrel) KJØRT PÅ NYTT mot sluttkoden. Resultat: alle drept unntatt fem ekvivalente (under). De 96 øvrige eldre mutantene (lifecycle, risk, skill, drift, json, K9-etiketten) gjelder uendret kode med uendrede tester og er ikke kjørt på nytt.
  **Rettelse fra fiksrunde 1:** HS11, HS12/S53 og ST09 ble da kalt «ekvivalente»; det stemte ikke. De er ekvivalente KUN for en kjede som ikke er rehashet, og de er nå drept av `wpev18-chain-bound` (F0-F3, F1b, F2b, F2c, F1c). RD15 (den tidlige klassekontrollen bruker lagret klasse) ble et
  ekte testhull da klassen også avgjøres under låsen (den fanger samme avslag senere), og er drept av en test av rekkefølgen (klasse før bevis).
  **Fem ekvivalente (samme observerbare oppførsel), hver bekreftet ved at den overlevde hele modulen:** (1) RD13: `classesForActivation` med `now.activation_class` i stedet for `maks(lagret, utledet)`: den første kantvurderingen bruker allerede den LAGREDE klassen (en senket klasse slipper aldri release-pipelinen forbi), og eieren
  kan aktivere både E1 og E2. (2) R2-AU03-EQ: å fryse registerets egen binding i stedet for en kopi av den: porten kan like lite skrive til den, og ingenting annet leser objektets identitet. (3) og (4) A: TRG01 og SQL18: TRUNCATE-triggerne på `skills` og `versions` er forsvar i dybden som er redundante (TRUNCATE av en tabell
  en fremmednøkkel peker på gir `0A000`, og med CASCADE treffer triggerne på `transitions` og `review_requests`); beholdt. (5) B: S32: forhåndssjekken `findTransitionByApproval` er en optimalisering: den unike indeksen `approval_once` gir samme årsak (`approval_replayed`), og hele transaksjonen (også avviklingen av forrige ACTIVE) rulles tilbake.

`NOT VERIFIED`: ingenting kjørt på NAS eller live; seeding av hele produksjonsmanifestet; aktiveringsautoritetens ekte signering; eierens signerte forsegling av baselinen; samtidighet utover det embedded Postgres viser (to forbindelser mot én instans); bevis er selvrapportert (§4); et kuttet hale uten eksternt sjekkpunkt (§6).

## 13. Forslag (ikke ført; til lead)

Forslag til D-rader (aktørmatrisen, E-klassemappingen, tenant-hash-kjeden, grandfathering, hendelse kun ved ekte tilstandsendring, gap som avledet projeksjon; og fra fiksrunde 1: hash over skill- og versjonstilstand, strengt portsvar, ny utledning av klasse ved aktivering, E3 aldri seedet,
reserverte nøkkelprefikser, revisjon av avslag, `v`-prefiks på hendelsesversjonen; og fra fiksrunde 2: tenant-id valideres ved inngangen med konvoluttens alfabet og uten hemmelighetsformer (`tenant_invalid`, ingen revisjon), klassen avgjøres to ganger (hurtigavvisning utenfor og den endelige avgjørelsen
under tenantlåsen), porten får en frosset kopi av bindingen, katalogen er inndata (duplikat, ugyldig oppføring og utilgjengelig port gir lukkede feil; trygge kanter bruker ikke katalogen), replay slås opp FØR katalogen, `inTenant` som eneste transaksjonsgrense med oversettelse av alle databasefeil,
«forseglet» = minst én grandfathered skill med `no_seedable`) og Q-rader (Q-A, Q-C, Q-F besvart; nye kandidater: Q-G logisk backup og restore av registeret, §11; Q-H tidsavbrudd på `authority.verify` og sidevis `verifyChain`, §5/§6) står i byggerens rapporter til lead. Ingen delt dokumentfil (beslutningslogg, åpne spørsmål, lukkingsmatrise, status) er endret av denne pakken.
