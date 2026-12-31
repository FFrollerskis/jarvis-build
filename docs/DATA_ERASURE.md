# Q-20 — Data Erasure Foundation

**Status: VERIFIED/CLOSED (2026-08-16) → D-40.** Host-bevist av Tobias på ekte Windows/Docker-host,
run_id `eaabe2b1` — alle `q20_*`-felt PASS, `hard_fail=false`, `q21_runtime_role_safe=PASS` uendret.
Full evidens: docs/RUNTIME_GATES.md ("Q-20 FINAL CLOSURE"), docs/DECISIONS_AND_ASSUMPTIONS.md (D-40).

**Dette er en teknisk data-erasure-foundation — IKKE en juridisk GDPR-compliance-sertifisering.**
Bygget for å redusere persondata-eksponeringsrisikoen FØR UA-2 P1 (flere kunnskapskilder: Drive,
e-post, møter, Obsidian) øker mengden ingestert persondata betydelig (se Q-20 i OPEN_QUESTIONS.md).

## 1. Mål

Etter en utført purge skal målrettet innhold være fysisk fjernet fra aktive Jarvis-datalagre og ikke
kunne hentes via vanlig SQL, FTS, vector, hybrid, memory-retrieval eller knowledge-retrieval — og skal
ikke automatisk gjenoppstå ved neste source-sync.

Dette er IKKE bare soft delete (som allerede finnes for knowledge-tombstones, Q-20s opprinnelige gap).

## 2. Persistent-data inventory

Kartlagt ved lesing av faktisk skjema (`modules/core/src/db/migrations/*.sql`), ikke antatt.

### A. CONTENT (må hard-slettes)

| Tabell.kolonne | Innhold |
|---|---|
| `messages.content` | Meldingstekst (samtale) |
| `memory_items.subject`, `memory_items.content` | Minneinnhold |
| `memory_versions.subject`, `memory_versions.content` | Historiske versjoner av minneinnhold |
| `summaries.content` | Genererte oppsummeringer |
| `decisions.content` | Beslutningstekst |
| `commitments.content` | Forpliktelsestekst |
| `commitment_items.title` | Tittel i forpliktelsesmotoren (WP-JX3a, migrasjon 220): kort fritekst. Hendelser, kildelenker og idempotensnøkler har ingen fritekst |
| `deadlines.title` | Fristtittel |
| `telephony_call_sessions.remote_e164`, `.script`, `.purpose_basis_note` | Telefonikjernen (WP-JX5a, migrasjon 223): motpartens nummer og manuset finnes KUN mens sesjonen er åpen (nullstilles når den avsluttes); tenant-bundet hash og maskert hint beholdes til oppbevaringsfristen. Eierens egne numre: `telephony_numbers.e164`/`transfer_e164`. Ingen samtaletekst lagres |
| `knowledge_documents.title`, `knowledge_documents.content` | Ingestert dokumentinnhold (UA-2 P0) |
| `artifacts.content` | Jobb-genererte artefakter (tekst/kode/filinnhold) |
| `expert_versions.canonical_json` | Kuratert ekspertpakke (WP-EX0b, migrasjon 190): kunnskap som kan være selskapsintern, og private pakker (`experts.owner_person_id`). Rå kildetekst lagres aldri her (kun sjekksum og karantene-referanse) |

**D-358-notat (funnet ved kildekode-gjennomgang, ikke en ny Tobias-rapport):** `memory_versions` sin
`forbid_mutation()`-trigger (008_memory.sql) var FØR D-358 EKSAKT like ubetinget som `events`/
`audit_events` sin (§D under) - til forskjell fra DEM var `memory_versions` ALDRI ment å være
strukturelt blokkert (den står i DENNE tabellen, §A, ikke §D) - en reell, uteste bug, ikke en bevisst
"blokkert, ikke fake COMPLETE"-grense. Fikset med en NAVNGITT, transaksjonslokal GUC-unntaksvei
(`062_memory_erasure_bypass.sql`, `jarvis.erasure_in_progress` + `TG_TABLE_NAME='memory_versions'`) -
`events`/`audit_events` sin trigger forblir UENDRET ubetinget, SAMME garanti som §D under beskriver.
Se D-358 i DECISIONS_AND_ASSUMPTIONS.md.

### B. DERIVED CONTENT (må slettes sammen med originalen)

| Tabell | Avledet fra |
|---|---|
| `embeddings.embedding`/`.vec` | `memory_items` (PK = `memory_item_id`, samme rad) |
| `knowledge_embeddings.embedding`/`.vec` | `knowledge_documents` (PK = `knowledge_document_id`, samme rad) |
| `memory_items.fts`, `knowledge_documents.fts` | GENERATED-kolonner — forsvinner automatisk med raden, ingen egen sletting nødvendig |
| `entities`, `relations`, `memory_item_entities` | Utledet minnegraf, space-skopet |
| `memory_versions` | Historiske snapshots av en `memory_item` |
| `commitment_events`, `commitment_source_links`, `commitment_command_keys` | Historikk, kildelenker og huskede svar per idempotensnøkkel for en `commitment_items`-rad; slettes sammen med den |
| `telephony_call_session_events` | Append-only samtalehistorikk (tilstander, koder og id-er) for en `telephony_call_sessions`-rad; slettes sammen med den |
| `expert_claims`, `expert_sources` | Projeksjoner av en ekspertversjons kanoniske tekst (`expert_versions`); slettes sammen med versjonen |
| `expert_evals`, `expert_recall_events`, `expert_usage_events`, `expert_version_transitions` | Bevis- og loggrader knyttet til ekspertversjonen (eval-dossier, tilbakekalling, bruk, hash-kjedet overgangslogg). Slettes som HELE kjeder: én eksperts kjede ligger helt i ett minnerom, så en sletting etterlater aldri en kjede med hull |

### C. OPERATIONAL METADATA (beholdes — inneholder ikke slettet innhold)

`tenants`, `people`, `person_tenants`, `organizations`, `projects`, `sites`, `rooms`, `devices`,
`memory_spaces` (identitet/topologi), `sessions` (kanal/enhet/status — selve innholdet ligger i
`messages`, slettes separat), `capabilities` (globalt verktøyregister, ikke tenant-data), `approvals`
(forbrukte nonce/utløp, ingen brukerinnhold), `cost_events` (kun beløp/metrikker),
`scheduler_state`/`brief_seen` (operasjonell schedulertilstand), `memory_sources` (kind/ref/trust_level
— en peker, ikke selve innholdet).

**Residual-eksponeringsnotat (ikke skjult, se §6):** `tasks.contract`/`tasks.result`/`tasks.goal` og
`tool_executions.before_state`/`after_state` er `jsonb`/fritekst-felt som TEORETISK kan inneholde
brukerinnhold (f.eks. en jobbs mål-tekst, eller et verktøykalls faktiske parametre/respons). Ingen av
disse har en stabil, strukturert kobling til et konkret `memory_item`/`knowledge_document`/`session_id`
som denne foundation-versjonen kan bruke til å målrettet slette KUN det relevante innholdet uten å
risikere å slette urelatert operasjonell historikk. **Ikke dekket av hard-delete i v1** — reelt residual
gap, dokumentert eksplisitt fremfor skjult. Unntak: `person`-scope tømmer innholdet i oppgavene personen
eier (mål, kontrakt, resultat, sjekkpunkt, feiltekst; raden står) og sletter deres `artifacts`, `person`- og
`tenant`-omfanget tømmer i tillegg sammendraget i selvendringsforespørsler og (med `conversation`) innholdet i
bekreftelseskort (`action_confirmations`; raden står), og full `tenant`-skopet purge sletter `artifacts` (som HAR en direkte `tenant_id`-kolonne og et rendyrket
`content`-felt, se §3).

`tool_executions` bærer siden WP-SECFIX25 (migrasjon 319) også en aktør-referanse (`actor_person_id`, `actor_session_id`, `task_id`, `trace_id`): sporet av hvem som reserverte en skrivende handling. Den er av samme art som
`audit_events` (pseudonyme id-er, ingen innhold) og slettes ikke av noe omfang.

### D. SECURITY/AUDIT (append-only — strukturelt BLOKKERT for hard-delete i v1)

`events` og `audit_events` har en ubetinget `forbid_mutation()`-trigger
(`BEFORE UPDATE OR DELETE ... RAISE EXCEPTION`, `002_sessions_events.sql`/`004_audit_cost.sql`) som
gjelder for **enhver rolle, inkludert superbruker** — den kan ikke omgås uten å endre/droppe selve
triggeren, noe som ville svekket et eksisterende, bevisst tamper-evidence-fundament (bl.a. Q-18-bevis,
D-pipeline-revisjon) langt utover Q-20 sitt scope. `events.payload` og `audit_events.payload` er
`jsonb`-felt som strukturelt KAN inneholde persondata (spesielt `events.payload` — rå ingestion-nyttelast
fra Ingestion Zone). **BLOKKERT, ikke fake COMPLETE:** disse to feltene inngår IKKE i noen hard-delete-
sti i denne versjonen. Dokumentert som en eksplisitt, kjent begrensning (se §6/§9 nedenfor og
`docs/OPEN_QUESTIONS.md` for videre oppfølging — en fremtidig løsning krever en bevisst
arkitekturbeslutning om selektiv payload-redaksjon uten å svekke append-only-garantien for selve raden).
Det gjelder blant annet AI-rådets spørsmål og svar, som ligger som hendelser i `events`.

### Observability (§11 i BO-en)

- **Langfuse-traces / lokal JSONL-fallback (`var/traces.jsonl`)**: `ModelGateway` sender prompt/
  completion-tekst til trace-sinken (BO-09/D-27). Dette er en EKSTERN sink (Langfuse) eller en lokal
  fil utenfor Postgres-RLS-modellen. **Ikke dekket av denne foundationen** — ingen automatisert purge-
  vei bygget mot Langfuse sitt API eller `var/traces.jsonl` i v1. Dokumentert BLOKKERT/utsatt, ikke
  skjult.
- **Applikasjonslogger**: gjennomgått — eksisterende praksis (D-30 sin `JARVIS_STREAM_DEBUG`-
  diagnostikk, `pool.ts` sin feillogging) logger eksplisitt kun type/timing/trunkerte feilmeldinger,
  aldri fullt innhold. Ingen aktiv logger identifisert som skriver fullt melding-/minneinnhold. Dette er
  **"ikke identifisert", ikke "bevist fraværende"** — ærlig formulert, ikke en garanti.

## 3. Scope-modell

Ett sentralt, typed scope-uttrykk (`modules/erasure/src/scope.ts`), tenant_id ALLTID eksplisitt påkrevd:

```ts
type ErasureScope =
  | { type: "tenant"; tenant_id: string }
  | { type: "person"; tenant_id: string; person_id: string }
  | { type: "memory_space"; tenant_id: string; memory_space_id: MemorySpace }
  | { type: "knowledge_source"; tenant_id: string; source_type: string; source_instance_id: string }
  | { type: "knowledge_document"; tenant_id: string; knowledge_document_id: string }
  | { type: "conversation"; tenant_id: string; session_id: string };
```

Ingen cross-tenant purge er mulig: enhver spørring kjøres med `SET LOCAL jarvis.tenant_id`
(+ `jarvis.memory_spaces` der relevant) satt til NØYAKTIG scopets egen tenant/space — identisk RLS-
håndhevelse som resten av systemet (Q-21), ALDRI en superbruker/BYPASSRLS-tilkobling.

| Scope | Dekker |
|---|---|
| `knowledge_document` | Én `knowledge_documents`-rad + tilhørende `knowledge_embeddings`-rad |
| `knowledge_source` | Alle `knowledge_documents`/`knowledge_embeddings` for én (tenant, source_type, source_instance_id) |
| `memory_space` | Alt minneinnhold (`memory_items`+avledet) OG alle knowledge-dokumenter i det spacet (samme tenant) OG domenedataene i spacet, deriblant CRM-kjernen (WP-SECFIX33) OG alle ekspertregister-tabeller (WP-EX0b: `experts` med versjoner, projeksjoner, eval-, tilbakekallings-, bruks- og overgangsrader) i spacet, og forpliktelsesmotorens fire tabeller (WP-JX3a) og telefonikjernens tre tabeller (WP-JX5a: numre, samtalesesjoner og historikk). Samtaler (`messages`/`sessions`) har ikke noe område og beholdes; planen sier det (`conversation_history`) |
| `conversation` | `messages` + `sessions`-raden for én session |
| `person` | Alt gjenfinnbart om personen i alle spaces: `memory_items` med versjoner, lenker, koblinger og vektorer; episoder; sammendrag og profiler som bygger på personens minner; entiteter og relasjoner ingen andres minner bruker; beslutninger og forpliktelser med kilde i personens samtaler eller minner; conversations (sessions+messages); innholdet i personens oppgaver (raden står) og deres artefakter; innholdet i bekreftelseskort og selvendringsforespørsler; personens egne mål, beslutninger, risikoer og scenarier utenfor virksomhetsrommene (`business`/`project`); det personen la til eller opprettet i familiesirkelen; personkoblede domenedata; personens PRIVATE ekspertpakker (`experts.owner_person_id`, hele kjeder); personens egne forpliktelser utenfor virksomhetsrommene (`commitment_items.owner_person_id`, med historikk, lenker og idempotensnøkler); virksomhetens (`business`/`project`) beholdes |
| `tenant` | Union av alt over for hele tenanten + `artifacts` (se residual-notat §2) |

**Rom uten `memory_spaces`-rad (WP-SECFIX24):** ingen romskopet tabell har fremmednøkkel til `memory_spaces`, og en tenant får normalt rad bare for noen av rommene. Slettingen henter derfor ikke rommene fra katalogen alene. `tenant` går gjennom
HVERT rom, ett per RLS-kontekst (først rommene med rad, så resten; grafens entiteter til slutt, etter lenkene i alle rom). `person`, `knowledge_document` og `knowledge_source` går gjennom rommene med rad (uten `health` samlet, `health` for seg) og deretter hvert rom uten rad,
alene. `memory_space` tar alltid rommet som oppgis. Alle tabeller i per-rom-planen dekkes dermed i alle rom, med samme tall i forhåndsvisning og utførelse. En strukturvakt (`modules/erasure/test/d395-erasure-coverage.test.ts`, blokk D) feiler når en
ny romskopet tabell verken står i per-rom-planen eller i en begrunnet unntaksliste (`events`, romkatalogen `memory_spaces`, arbeidskøen `vision_snapshot_tombstones`, eierkonfigurerte policyer og kaskadeslettede tabeller): unntakene slettes ikke av per-rom-planen, uansett rom.

**Koblinger mellom rom (WP-SECFIX26):** fremmednøklene har ingen rom-kolonne. Skrivestiene godtar en kobling (kort → kampanje og fast utgift; fast utgift og anskaffelse → betaling; eksperiment, variant og anbefaling → kampanje; anbefaling → åpen sløyfe) bare til en rad i samme rom. Koblinger
som finnes fra før, fjernes FØR målene slettes: en rad som beholdes mister pekeren (telles som `cross_room_links_removed`), og en hendelse eller anbefaling om en slettet kampanje slettes med kampanjen. I `memory_space`-omfanget beholdes en entitet i grafen som andre rom fortsatt lenker til eller har
relasjon til; entiteter bare det slettede rommet brukte, slettes også når de ligger i et annet rom. Forhåndsvisning og utførelse gir samme tall.

**CRM-kjernen (WP-SECFIX33):** `business_companies`, `business_contacts`, `business_leads`, `business_opportunities`, `business_activities`, `business_followups`, `business_scores` og `business_open_loops` hører til et minneområde og slettes av `memory_space` (det området) og `tenant` (alle områder, også
`health` og områder uten `memory_spaces`-rad), barn før foreldre. Alle åpne sløyfer i området tas, også de rene CRM-sløyfene. Koblinger til CRM fra ANDRE områder fjernes først: pekeren i en rad som beholdes (CRM-rader, saker, avtaler, produktpunkter, leverandører, samtaleidentiteter, brukskontoer, anbefalinger)
tømmes og telles som `cross_room_links_removed` (en brukskonto blir ulenket); samtykkebeslutninger, samtykkehendelser og churn-vurderinger kan ikke stå uten kontakten eller selskapet og slettes (telles i sin tabell). Koblinger en forespørsel oppgir til et selskap, en kontakt, et lead, en mulighet eller en aktivitet, godtas
bare i samme område (CRM-tjenestene, pipelinen, produktpunkter, samtykke og attribusjon; support, avtaler og drift gjorde det fra før). Unntak: en tilbaketrekking eller et avslag kan alltid registreres når området alt har en beslutning for kontakten. Pekere som kopieres fra en rad som alt finnes, kontrolleres ikke, så en eldre kryssromspeker kan videreføres til nye rader (aktiviteten når et lead lukkes eller en avtaleversjon registreres, og åpne sløyfer fra sveipet); slettingen av området fjerner dem på samme måte. Migrasjon `306_crm_erasure_delete_grant.sql` gir `jarvis_app` DELETE på selskaper, kontakter, aktiviteter og oppfølginger.
Anbefalinger, beslutninger og situasjoner slettes før den første sløyfeslettingen: en situasjon laget av en sløyfe (situasjonsbroen) stoppet ellers slettingen av området på en fremmednøkkel. **Bokføring:** det bokførte regnskapet føres i regnskapssystemet utenfor Jarvis og slettes ikke av noen sletting her; heller ikke
noe hos bank eller betalingsleverandører endres. Jarvis' egne finansrader (pekere, forslag, transaksjonsspeil) slettes med rommet og tenanten som før; budsjettversjonene (`finance_budgets`, uforanderlig historikk på tenantnivå) blir stående. **Person-omfanget rører ikke CRM** (§10).

**Person-omfanget:** planen og kvitteringen lister det som slettes per tabell, og `retained` lister det som beholdes med begrunnelse (kunnskapsdokumenter, oppgaveradene og verktøyjournalen, delte domenedata (herunder radarfunn: offentlige feeddata uten personkolonne), entiteter andres minner bruker, beslutninger, forpliktelser og frister uten sporbar personkilde, virksomhetens forpliktelser i forpliktelsesmotoren, revisjon og sikkerhetskopier). Et sammendrag eller en profil som bygger på minst ett av personens minner slettes helt. Innholdet i personens oppgaver (mål, kontrakt, resultat, sjekkpunkt, feiltekst) tømmes og telles som `tasks_content`; en ikke fullført oppgave avbrytes. Et dagssammendrag erstatter minnene det bygger på, så andres minner i et slettet sammendrag gjøres aktive igjen (`memory_items_reactivated`; vises som gjenopprettet, ikke slettet) - bare når det siste ugyldiggjøringssporet deres er konsolideringen, aldri når eieren senere har glemt eller avvist dem. Et bekreftelseskort som fortsatt kunne godkjennes eller utføres settes `expired`. I en familiesirkel beholdes andres elementer i en liste personen opprettet (listen anonymiseres), og andres avkryssinger og avlysninger mister bare personpekeren. Et felles mål uten eier utenfor virksomhetsrommene regnes som opprettet-av sitt: det slettes sammen med ALLE nøkkelresultatene, også dem andre har lagt til. Detaljer: `docs/runbooks/WPH3_MEMORY_CENTER.md`.

**Delte rom (`business`, `project`, `shared`, `home`):** en persons minnerad endres eller trekkes aldri av en annens utsagn (ellers ville den enes tekst overlevd den enes sletting inne i den andres rad). Sier to personers aktive fakta om samme emne noe forskjellig, merkes BEGGE radene som omstridt (`has_conflict`) og det revideres med bare id-er (`memory.cross_person_conflict`). Et forslag i karantene (innlimt tekst, `memory.propose`, lav konfidens) merker ingen andres rad; merkingen skjer når det godkjennes. «Glem» gjelder eierens hovedrad om emnet og godkjente forslag om samme emne: de gjeldende ugyldiggjøres, og de som alt var ugyldiggjort (f.eks. arkivert), får glemselen ført. Svarer uttrekket med emnet til ett godkjent forslag, gjelder «glem» bare det forslaget. «Glem» uten egen aktiv rad ugyldiggjør ingen andres: andres faktum om emnet merkes og revideres (`memory.cross_person_negation`), og svaret er et eget utfall (`CONFLICT_FLAGGED`), ikke tomt. Merket er et flagg uten innhold og blir stående om den andre senere slettes. Personlige rom (`personal`, `health`, `guest`) merker aldri andres rader.

**«Glem» etter dagskonsolideringen:** et faktum konsolideringen har lagt inn i et dagssammendrag, står ugyldiggjort, og en senere sletting av en annen i samme sammendrag gjør det aktivt igjen - med mindre eieren har «glemt» det og glemselen er ført på den arkiverte raden. Det er beste forsøk, ikke en garanti: uttrekket får se inntil seks av eierens egne arkiverte fakta som deler ordstammer med ytringen (norsk fulltekstsøk i emne og innhold, de beste treffene først; har ytringen ord med aksent, får treff på ytringens egne ord og treff bare uten aksent annenhver plass), og det er modellen som svarer «glem» eller ikke. Ingen glemsel føres når ytringen ikke nevner faktumet med ord fulltekstsøket kjenner igjen («glem den», synonymer, noen uregelmessige bøyninger, sammensatte ord og ord skrevet uten aksenten de er lagret med), når seks andre arkiverte fakta treffer minst like godt (ved ord med aksent deles plassene mellom to treffgrupper, så tre i samme gruppe kan være nok), når modellen ikke svarer «glem» på det viste emnet, eller når ytringen kommer fra en ubetrodd kilde. Den motsatte veien dekkes: et ord med aksent søkes også uten den, så tekst lagret uten aksenten finnes (kafé/kafe). Av en ytring brukes høyst 500 ulike innholdsord. Nevn derfor det som skal glemmes med navn. Det finnes i dag ingen egen flate for å peke ut en arkivert rad. Teksten i selve sammendraget endres ikke.

**Kjent gap:** `knowledge_documents` har ingen person-/subject-kolonne i dagens skjema — `person`-scope
kan derfor IKKE målrettet slette en gitt persons knowledge-dokumenter (kun kilde-/dokument-/space-nivå).
Dokumentert som residual gap, foreslått løst ved UA-2 P1 hvis behov oppstår (egen post i
OPEN_QUESTIONS.md).

**Kjent gap (ekspertregisteret, WP-EX0b):** `person`-scope sletter personens PRIVATE pakker, men ikke selskapets pakker
personen bare har registrert: de er selskapets kunnskap, og `actor_ref` (`user:<person_id>`, en pseudonym referanse) på
dem omskrives ikke (radene er append-only). Pseudonymisering ved sletting er en åpen eierbeslutning (samme spørsmål som
for `audit_events`). Se `docs/runbooks/WPEX0B_EXPERT_REGISTRY.md`.

## 4. Erasure service

`modules/erasure` (`@jarvis/erasure`), avhengig av `@jarvis/core` + `@jarvis/contracts`. Rå SQL på
tvers av tabeller — samme etablerte mønster som `modules/watchdog/src/backup.ts` (BackupService), ikke
en ny arkitektur-stil.

- `previewErasure(pool, scope)`: read-only, deterministisk, returnerer KUN identifiers/counts/safe
  metadata (aldri payload). Ingen skriving.
- `executeErasure(pool, ledgerPool, policy, identity, scope, requestId, approval?)`: policy-sjekk FØRST
  (se §7), deretter faktisk `DELETE` i riktig FK-trygg rekkefølge i én transaksjon per scope-del,
  fail-closed (se §5). Skriver `erasure_requests`-ledger-rad (se §6) og
  `erasure_fingerprints`-suppresjonsrader (se §5) for berørte knowledge-dokumenter.
- `verifyErasure(pool, scope, verification)`: kjører de faktiske retrieval-veiene (FTS/vector/hybrid/
  memory/knowledge) mot en gitt "sentinel"-streng og bekrefter 0 treff — brukes av
  `q20-erasure-live.ts` og suite-testene, ikke en egen separat sti.

## 5. Hard delete + rekkefølge

Transaksjonell, FK-trygg rekkefølge per scope (barn før foreldre):

- **memory_space**: koblinger inn i rommet fra andre rom (§3) → `memory_versions` → `memory_item_entities` → `embeddings` → `relations` →
  `summaries`/`decisions`/`commitments`/`deadlines` → `memory_items` →
  `knowledge_embeddings` → `knowledge_documents` → … → `entities` (etter lenkene og relasjonene; i `tenant`-omfanget
  først når ALLE rom er gått gjennom, fordi en entitet lenkes fra minner i andre rom og fremmednøkkelen har ingen kaskade).
- **conversation**: `messages` → `sessions`.
- **knowledge_document**/**knowledge_source**: `knowledge_embeddings` → `knowledge_documents`.
- **ekspertregisteret** (WP-EX0b, del av `memory_space`/`person`/`tenant`): `expert_version_transitions` →
  `expert_usage_events` → `expert_recall_events` → `expert_evals` → `expert_claims`/`expert_sources` →
  `expert_versions` → `experts`. `DELETE` er kun tillatt i slettetransaksjonen (`jarvis.erasure_in_progress`, samme
  unntaksvei som `memory_versions`); enhver annen sletting (og enhver endring) nektes av trigger, også for
  `jarvis_app`. Utenfor riktig romkontekst finner en sletting 0 rader (RLS-blind): testet at radene faktisk forsvinner
  og at andre eksperters kjeder fortsatt verifiserer.

- **forpliktelsesmotoren** (WP-JX3a, del av `memory_space`/`person`/`tenant`): `commitment_source_links` → `commitment_command_keys` →
  `commitment_events` → `commitment_items`. `DELETE` er kun tillatt i slettetransaksjonen (trigger, samme GUC som over), også for `jarvis_app`. Kildene lenkene
  peker på slettes av sine egne regler, ikke herfra. Rom uten `memory_spaces`-rad er dekket som for alle andre tabeller (se §3).

- **telefonikjernen** (WP-JX5a, del av `memory_space`/`tenant`): `telephony_call_session_events` → `telephony_call_sessions` → `telephony_numbers`. `DELETE` er kun tillatt i slettetransaksjonen (trigger, samme GUC), eller for
  UTLØPTE sesjoner i oppbevaringsryddingen; et nummer slettes bare av en sletting. `person`-omfanget beholder radene som tenantens delte journal (som kommunikasjonsjournalen).

Feiler ett steg: HELE transaksjonen rulles tilbake (ingen delvis sletting), request markeres `failed`
med en TRYGG (ikke-payload) feilmelding, og resultatet rapporteres ALDRI som `COMPLETE`.

### Resurrection protection (§5 i BO-en)

`erasure_fingerprints` (migrasjon `018_erasure.sql`) er en generell suppresjons-ledger. Den lagrer
**ALDRI** slettet `body`/`title`/`content` — kun:

- `tenant_id`
- `source_type`, `source_instance_id` (kilde-identitet, ikke innhold)
- `fingerprint` — `sha256(tenant_id | source_type | source_instance_id | external_id)`, IKKE selve
  `external_id` i klartekst (ekstra lag: selv en identifikator som kunne indikere hva som ble slettet,
  hashes)
- `erasure_request_id`, `created_at`

`KnowledgeSyncService.sync()` (`modules/knowledge/src/sync.ts`) sjekker fingerprint-ledgeren FØR den
oppretter et NYTT canonical document (samme sjekk som allerede finnes for dedupe via
`(tenant_id, source_type, source_instance_id, external_id)`) — finnes en matchende fingerprint,
hoppes dokumentet over (`report.suppressed += 1`), ALDRI re-insertet. Dette er strengt begrenset til
knowledge-sync (den eneste automatiske re-ingestion-løkken i systemet i dag) — `memory_items`/
`messages` har ingen tilsvarende automatisk gjenoppstår-vei, så ingen suppresjon er nødvendig der
(dokumentert bevisst avgrensning, ikke et hull).

## 6. Erasure receipt / ledger

`erasure_requests` (migrasjon `018_erasure.sql`):

```
request_id, tenant_id, scope_type, scope_summary (jsonb - KUN identifiers, se under),
status ('pending'|'completed'|'failed'), record_counts (jsonb - per tabell antall),
started_at, completed_at, actor_person_id, actor_device_id, error (text, trygg/trunkert)
```

`scope_summary` inneholder samme felt som selve `ErasureScope`-objektet (tenant_id/space/document_id/
session_id/source_type/source_instance_id/person_id) — dette er IDENTIFIKATORER som allerede var kjent
FØR sletting (adressen til hva som skulle slettes), ALDRI selve innholdet. Testet eksplisitt
(`receipt-safety.test.ts`): en sentinel-streng plantet i `content` finnes ALDRI i noen kolonne på
`erasure_requests`- eller `erasure_fingerprints`-radene etter en purge.

ALDRI lagret i ledger/receipt: slettet tekst, prompt-innhold, e-postinnhold, samtale-body, rå
persondata-nyttelast.

## 7. Policy / risk-integrasjon

**Ingen ny separat auth-modell.** `executeErasure()` bygger et `ToolCall`
(`{ tool_id: "data-erasure", action: "purge", capability_class: "D", parameters: <scope> }`) og kaller
DIREKTE inn i den eksisterende `PolicyGateway.authorize()` (`@jarvis/policy`) — nøyaktig samme
sovereign-/approval-/nonce-replay-mekanisme som ALLE andre klasse-D-handlinger i systemet
(`modules/policy/src/policy-gateway.ts`). Owner sovereign-modus kjører uten approval (som andre D-kall);
delegerte/scoped identiteter må sende en gyldig signert `approval` (samme `verifyApproval`/
`PgApprovalStore`-nonce-lager som resten av D-pipeline). `previewErasure()` er alltid tillatt (read-
only, ingen policy-sjekk nødvendig — speiler `capability_class: "A"`-semantikk).

### §9-unntak: INGEN recovery-snapshot av innholdet som slettes

Normal D-pipeline i `ToolGateway` (`gateway.ts`) leser før/etter-tilstand via `preflight_action` og
lagrer et `before_state`-recovery-snapshot i `tool_executions` — designet for EKSTERNE, reversible
handlinger (f.eks. HA lås/alarm, `rollback_procedure`). **Bevisst IKKE brukt her:** å kjøre en ekte
hard-delete gjennom den generiske D-pipelinen ville lagret en KOPI av akkurat det innholdet som skal
slettes i `before_state` — det ville strukturelt UNDERGRAVE erasure. Derfor kaller `executeErasure()`
`PolicyGateway.authorize()` DIREKTE (kun ALLOW/DENY-avgjørelsen, samme sovereign/approval/nonce-logikk),
og skriver sin EGEN trygge `erasure_requests`-ledger-rad (§6, kun identifiers/counts) i stedet for å gå
via `ToolGateway.execute()`. Dette er en eksplisitt, dokumentert sikkerhetsunntak for irreversibel data
erasure — ikke en omgåelse av policy-håndhevelsen (ALLOW/DENY-beslutningen er identisk streng), kun av
det spesifikke recovery-snapshot-steget som ville vært kontraproduktivt for nettopp denne handlingen.

## 8. Backup / restore-kontrakt

`modules/watchdog/src/backup.ts` (`BackupService`) sin `TIER1_TABLES`-liste er utvidet med
`knowledge_documents`, `knowledge_embeddings` (manglet helt fra UA-2 P0 — reell pre-eksisterende gap,
fikset her), samt `erasure_requests`/`erasure_fingerprints` (ledgeren MÅ overleve en restore for at
suppresjon skal fortsette å virke).

**Restore-erasure-kontrakt:** en `pg_dump` eller logisk sikkerhetskopi tatt FØR en sletting inneholder fortsatt det slettede innholdet. Etter lasting utfører gjenopprettingen derfor alle FULLFØRTE slettinger i den **nyeste slettejournalen**
(`erasure_requests`/`erasure_fingerprints`) som sikkerhetskopien ikke allerede har med, og kopierer journalen inn (`modules/watchdog/src/restore-erasure.ts`, `modules/erasure/src/restore-reapply.ts`):

- **Logisk restore (`BackupService.restore`)** krever valget `erasureLedger`: `{ kind: "database", pool }` (den gjeldende/gamle basen, admin-rolle), `{ kind: "backup", dir }` (mappen til en nyere sikkerhetskopi) eller `{ kind: "none" }` (uttrykkelig: ingen nyere journal finnes). Gjenanvendelsen skjer i restorens egen transaksjon.
- **pg_dump-restore (NAS):** kjør `modules/watchdog/scripts/reapply-erasures.ts` mot den gjenopprettede basen FØR appen startes (rekkefølgen under). Exit 0 = gjennomført og basen registrert; 1 = ikke fullført (ingenting endret); 2 = feil bruk.
- **Journalen må gå forbi basen (gjelder CLI-veien `reapply-erasures`):** den logiske restoren krever bare at journalen har sikkerhetskopiens egne fullførte slettinger, så kopiens egen journal (eller en tom, når kopien ingen har) godtas (`DEFERRED`: ingen tilsvarende kontroll der ennå). For CLI-en må kilden (`--ledger-db` eller `--ledger-backup`) inneholde den gjenopprettede basens nyeste revisjonsrad (samme id, tenant, type og tidspunkt) og ha minst én nyere (rader migreringen og gjenanvendelsen selv skriver teller ikke). Ellers nektes den (`restore_target_has_no_audit_rows`, `restore_erasure_ledger_missing_newest_row`, `restore_erasure_ledger_not_newer`), og CLI-en skriver ut journalens og basens nyeste tidspunkt. Sletteruten skriver alltid en revisjonsrad før den sletter, så en journal med en senere sletting går forbi basen.
- **`migrate` stopper på en gjenopprettet base:** `migrate` registrerer hvilken Postgres-klynge og database den kjører mot (`database_registration`, migrasjon 317). En databasedump lastet inn i en NY database eller klynge har en annen identitet, og `migrate` avslutter med `restored_database_not_registered` (api og worker venter på `migrate` og starter ikke) til `reapply-erasures` har gjennomført og registrert basen.
- Samme planfunksjon som den opprinnelige slettingen (`planScope`), i DAGENS versjon, kjørt som `jarvis_app` (RLS begrenser omfanget), og etterpå skal omfanget være tomt. Kunnskapsdokumenter fjernes i tillegg på slette-fingeravtrykk (`reapplyErasuresAfterRestore`).
- **CRM-kjernen gjentas, den utvides ikke (WP-SECFIX33):** kvitteringens liste over det beholdte (`erasure_requests.retained`) styrer om den tas. Den tas bare når lista finnes og ikke har `crm_core`. Uten liste (kvittering fra før den ble lagret) eller med `crm_core` blir CRM-radene, de rene CRM-sløyfene og koblingene til dem fra andre områder stående, slik de ble første gang. Alt annet følger dagens plan, ikke planen fra den gangen: det planen har fått med seg siden, slettes også.
- **Fail-closed:** kan journalen ikke leses, er den eldre enn sikkerhetskopiens egen, har den en ugyldig rad, eller går en sletting ikke gjennom, rulles hele gjenopprettingen tilbake og den er IKKE fullført.
- **Registrering:** en rad per tenant i revisjonsloggen, `security.restore_erasures_reapplied` (hvilken journal, antall, id-er og tellinger; aldri innhold).
- **Rekkefølge i sikkerhetskopien:** slettejournalen leses før dataene, så en sletting som står som fullført i kopien alltid er utført i dataene i samme kopi.

**Rekkefølge etter en gjenoppretting** (stopp api og worker først; alle kommandoer fra repoets rot):

```bash
# 1. Last dumpen (pg_restore). Behold den gamle basen under et annet navn hvis den finnes: den er den beste journalen.
# 2. Kjør migreringen. For en ny database eller klynge FEILER den med restored_database_not_registered (forventet; skjemaet er da oppgradert).
docker compose --env-file .env -f infra/local/docker-compose.yml run --rm migrate
# 3. Gjenanvend slettingene (velg ÉN kilde).
docker compose --env-file .env -f infra/local/docker-compose.yml run --rm -v /sti/til/nyere-sikkerhetskopi:/ledger:ro migrate \
  node --experimental-transform-types modules/watchdog/scripts/reapply-erasures.ts --ledger-backup /ledger
#    eller, med den gamle/nyere basen på samme Postgres-server: ... reapply-erasures.ts --ledger-db <databasenavn>
#    eller, uttrykkelig uten nyere journal:                     ... reapply-erasures.ts --no-newer-ledger
# 4. Start tjenestene.
docker compose --env-file .env -f infra/local/docker-compose.yml up -d
```

**Trinn 3 gjelder etter ENHVER gjenoppretting, også når trinn 2 lykkes.** `migrate` oppdager bare en NY identitet. Den oppdager IKKE: en gjenoppretting over samme database (`pg_restore --clean` inn i den eksisterende basen), en fysisk kopi av datamappen, en dump tatt før migrasjon 317 (den første `migrate` registrerer basen), eller tjenester startet uten `compose up` (en container som startes på nytt kjører ikke `migrate`). `pg_upgrade` gir ny klyngeidentitet: kjør da `reapply-erasures` med `--no-newer-ledger`.

`NOT VERIFIED`: kommandoene er ikke kjørt i en container på NAS-en (testet mot ekte Postgres uten Docker).

**Grense:** slettinger gjort etter den nyeste journalen du har (f.eks. hele basen er tapt og nyeste sikkerhetskopi er eldre) kan ikke gjenanvendes og må utføres på nytt. `none` registreres i loggen som `ledger_none`.

## 9. Idempotency

Samme `request_id` kjørt to ganger: `executeErasure()` sjekker `erasure_requests` FØRST — finnes raden
allerede med `status='completed'`, returneres de LAGREDE `record_counts` UTEN å forsøke sletting på
nytt (ingen feil, ingen dobbel destructive side-effect, ingen "resurrection"). Selve SQL-slettingen er
i tillegg naturlig idempotent (DELETE av rader som allerede er borte gir `rowCount=0`, ikke feil) —
dette gjelder også hvis samme SCOPE kjøres med en NY `request_id` etter at innholdet allerede er borte.

## 10. Kjent begrensning / videre arbeid

- `events`/`audit_events`-payload: strukturelt blokkert (append-only trigger), se §2/§10.
- Bekreftelseskort som opprettes av en tur som allerede pågår mens slettingen utføres, kan bli stående til de utløper (kort levetid).
- `tasks`-innhold tømmes av `person`-omfanget (via eieren av oppgaven); `tenant`-omfanget og `tool_executions` tømmes ikke, se §2 residual-notat.
- Langfuse/lokal trace-fil: ingen purge-integrasjon bygget.
- `person`-scope dekker ikke knowledge-dokumenter (mangler person-kolonne i skjema).
- Koblinger mellom rom håndteres for skriveveiene i §3 (WP-SECFIX26). Fremmednøklene har fortsatt ingen rom-kolonne: en kobling lagt inn utenom disse veiene (for eksempel direkte i databasen) mellom andre tabeller kan få slettingen til å feile lukket (status `failed`, transaksjonen rulles tilbake, ingenting slettes).
- `person`-omfanget rører ikke CRM-kjernen (selskaper, kontakter, leads, muligheter, aktiviteter, oppfølginger, lead-vurderinger og åpne sløyfer), heller ikke en kontakt som er koblet til personen (`conversation_identities.linked_person_id`) eller rader personen eier (`DEFERRED`: hva i CRM som er en persons data krever
  egen beslutning).
- Løse pekere (ingen fremmednøkkel) til en slettet CRM-rad i et ANNET område blir stående som en id uten innhold: `marketing_attributions.entity_id` og `commitment_items.subject_id`. `business_scores.entity_id` i et annet område kan bare oppstå ved innlegging utenom skrivestiene.
- Vedlikeholdssveipene går gjennom rom med `memory_spaces`-rad og rom uten rad som har rader i sveipets tabeller (WP-SECFIX26). Innhentingssveipet for syn (`poller`) er uendret og går bare gjennom rom med rad.
- Full juridisk GDPR-vurdering (dataminimering, lovlig grunnlag, DPIA utover dette tekniske notatet) er
  IKKE gjort — dette er en teknisk foundation, ikke en juridisk sertifisering.

Se `docs/OPEN_QUESTIONS.md` (Q-20) for status og `docs/RUNTIME_GATES.md` for host-akseptansebevis når
Tobias har kjørt `q20-erasure-live.ts`.

## 11. Samtidighet: skriving mens en sletting pågår

En sletting av tenant, person eller minneområde tar en rådgivende lås per tenant før den sletter noe. Hver skriver av gjenfinnbart innhold tar den samme låsen delt som første setning i skrivetransaksjonen (minner,
episoder, godkjenning og avvisning, dagssammendrag, konsolideringssveipet, profiler, vektorer, jobbartefakter og forpliktelsesmotorens kommandoer). En skriving kommer derfor enten helt FØR slettingen (og slettes av den) eller helt ETTER den.

En skriving som bygger på innhold lest FØR slettingen (uttrekket i en pågående samtaletur, et sammendrag modellen arbeider med, et forslag) har i tillegg et merke: antall fullførte slettinger som gjelder, tatt før
innholdet ble lest. Er det endret når skriveren har låsen, skrives ingenting (`erasure_completed`). Et jobbartefakt skrives ikke når jobbens innhold er slettet. En vektor skrives bare når raden den gjelder fortsatt finnes.

Grenser: en ny melding eller et nytt forslag etter at slettingen er ferdig er nye data og lagres; sensordata (syn, helse, lokasjon) som kommer inn etter slettingen er nye data.
Kode: `modules/core/src/services/erasure-fence.ts`.
