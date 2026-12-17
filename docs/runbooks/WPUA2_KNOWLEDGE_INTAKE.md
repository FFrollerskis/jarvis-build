# Kunnskapsinntak: synk-tilstand, kildeversjon, e-post i deler og inkrementell listing (WP-UA2a)

**Status (ærlig):** bygget og testet mot testdobler og ekte embedded Postgres (runtime-rollen, FORCE RLS). **Ikke verifisert** mot en ekte NAS-mappe, en ekte Drive-konto, ekte Office-filer, en ekte OCR-motor eller en ekte leverandør-delta-API
(se §7). Alt er **AV som standard**: uten `JARVIS_KNOWLEDGE_SYNC_STATE=on` er synken byte-lik før pakken (differensialtest for alle seks kildetyper).

Gjeldende dokumenthierarki: [ADR-001](../remediation/ADR-001-dokumenthierarki.md). Oppsett av selve kildene: [KNOWLEDGE_SOURCES.md](KNOWLEDGE_SOURCES.md). Personvern: [UA2_KNOWLEDGE_DPIA.md](../UA2_KNOWLEDGE_DPIA.md) (tillegg 2026-12) og
[PROCESSING_INVENTORY.md](../security/PROCESSING_INVENTORY.md).

## 1. Hva er koblet, og hva er IKKE koblet

| Del | Status | Merknad |
|---|---|---|
| Migrasjon `310_knowledge_sync_state.sql` (tabellen `knowledge_sync_state`, kolonnen `knowledge_documents.source_version`) | WIRED | Kjøres av `runMigrations`. Expand-only: tabellen er tom og kolonnen NULL til flagget slås på; gammel kode virker uendret. |
| Synk-tilstand (`KnowledgeSyncStateStore`, én port; `PgKnowledgeSyncStateStore`) | WIRED bak `JARVIS_KNOWLEDGE_SYNC_STATE` (AV) | `apps/api/src/worker-main.ts` kaller fabrikken `knowledgeSyncStateFromEnv(process.env, pool)` ÉN gang og gir SAMME lager til løperen og e-posthåndtereren; `undefined` (flagget ikke `on`) = AV. Lås: `apps/api/test/wpua2a-wiring.test.ts`. Flyt gjennom den EKTE worker-prosessen: `apps/api/test/wpua2a-worker-flow.test.ts`. |
| Kildeversjon (hopp over uendret innhold): Drive (`sheets: first`), filsystem, Obsidian, e-postvedlegg | WIRED bak flagget | Markøren er kildens egen endringsmarkør, aldri innhold. |
| Kildeversjon: Drive `sheets: all`, `meeting_transcript` | DEFERRED | Ingen markør per ark; tittel/metadata utledes ved parsing av innholdet. Leses alltid i sin helhet. |
| Kildeversjon: `github` | ikke aktuelt | Ingen filer leses (kun repo-beskrivelse og saker). |
| Én synk om gangen per kildeinstans (transaksjonslås) | WIRED bak flagget | Opptatt = `sync_state: "busy"`, ingenting skrives, løperen prøver igjen innen 30 min. |
| E-postinntak i deler med sjekkpunkt (Q-24 pkt 4) | WIRED bak flagget; selve koblingen er kun tekstvaktet (PARTIAL/DEFERRED) | AV = nøyaktig dagens enkeltsynk. Håndterens adferd med tilstand er bevist direkte mot embedded Postgres (`ua2a-email-chunks.test.ts`), men at `worker-main.ts` gir `syncState` til `emailIngestHandler` er kun låst av en TEKSTVAKT (`apps/api/test/wpua2a-wiring.test.ts`, B). Den EKTE worker-prosessen kjører ikke e-postløpet i noen test (`wpua2a-worker-flow.test.ts` bruker filsystemkilden; `modules/erasure/test/wpua2a-flow-composition.test.ts` setter sammen workerens kunnskapsløper i prosessen, ikke e-posthåndtereren). Ingen refaktorering av `worker-main.ts` i fiksrunde 1. |
| OCR-sensitivitet etter det FAKTISKE rommet (sikkerhetsrettelse) | WIRED, alltid på | Helse-rom og `special`-kilder: `SECRET_RESTRICTED` (kun lokal modell). I dag er kun `email:inbox` i `personal` registrert, så rettelsen endrer ingen atferd i dag; en latent feil er lukket. |
| `policyFor` på e-posthåndtereren (kildens sensitivitetsgulv/-tak og oppbevaring til synken) | DORMANT | Valgfri; ikke koblet i worker. Funn: håndteren sendte tidligere aldri kildens policy til `sync.sync`; rettelsen er testet (`ua2a-email-chunks.test.ts`: en definert policy gir dokumentene policyens sensitivitet og tillit, både uten og med tilstand). Kobles når flere e-postinstanser registreres. |
| Inkrementell listing (`listIncremental`, delta + utløpt markør + sidetak) | BUILT_UNWIRED | Mekanismen er bevist mot en falsk delta-kilde. INGEN ekte kilde har den. |
| Leverandørenes delta-API-er (e-post, Drive, kalender) | BLOCKED_EXTERNAL / NOT VERIFIED | Credentials og offisiell dokumentasjon mangler; se §5. |
| Backup/restore | `knowledge_sync_state` er IKKE Tier-1 | Avledet tilstand: etter restore gjør første synk en full innholdslesing (alltid trygt). |

## 2. Slik slår du det på (rekkefølge)

1. Ta backup som vanlig. Migrasjonen kjøres automatisk og er ufarlig å ha uten flagget.
2. Sett i `.env` (worker): `JARVIS_KNOWLEDGE_SYNC_STATE=on`. KUN den eksakte verdien `on` slår det på (`ON`, `true`, `1` og skrivefeil = AV).
   Valgfritt `JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS` (heltall 1-8784, standard 168 = én uke; ugyldig verdi = 168).
3. Start workeren på nytt. Første synk av hver kilde er **full** (ingen tilstand finnes ennå); fra andre synk hoppes uendrede poster over.
4. Slå på for én liten kilde først (filsystem/Obsidian), deretter Drive, til slutt e-postvedlegg.
5. Kontroller i loggen (`docker compose logs worker | grep knowledge_source_`): `knowledge_source_synced` har tall som `unchanged_by_version`, `full_read`, `listing_mode`. Loggen bærer aldri filnavn, versjonsmarkør, markørverdi eller meldings-id.
   `knowledge_source_sync_deferred` betyr at synken ble stoppet av tilstanden FØR noe ble skrevet (`busy` = en annen synk pågår, `conflict` = tilstanden ble flyttet, `unavailable` = tilstanden kunne ikke leses, eller kildens identitet er utenfor grensene under): ingenting er tombstonet, og kilden prøves igjen innen 30 min.
6. **Grenser for kildeidentiteten (kun med flagget PÅ):** kildetype 1-128 tegn og kildeinstans-id 1-1024 tegn (og høyst 2048 byte i UTF-8, fordi id-en inngår i en unik indeks). Tjenesten er strengere enn tabellens CHECK-regel (den teller UTF-16-enheter og krever høyst 2048 byte), så grensene som gjelder er tjenestens. En kilde utenfor grensene kan ikke bære tilstand: synken gir `sync_state: "unavailable"` hver runde (kilden listes ikke, ingenting skrives) til id-en er kortet ned eller flagget er AV. Med flagget AV gjelder ingen av grensene.

**Rull tilbake:** sett flagget AV (eller fjern det) og start workeren på nytt. Synken er da byte-lik før pakken og leser ikke tabellen eller kolonnen. Migrasjonen trenger ingen tilbakerulling (expand-only; en senere «contract»-migrasjon kan fjerne tabell og kolonne først når
koden ikke lenger kan kjøre uten dem). Vil du nullstille tilstanden for én kilde: slett radene (`DELETE FROM knowledge_sync_state WHERE source_instance_id = '...'` som admin) eller bruk erasure-scope `knowledge_source` (tilstanden slettes sammen med dokumentene); neste synk er full.

**Blandet drift** (én worker med flagget AV og en annen PÅ mot samme database) støttes og selvhelbreder: en AV-synk tar ikke låsen og skriver ikke `source_version`, men dokumentene den rører får `last_synced_at` etter målepunktet og leses derfor i sin helhet første gang en PÅ-synk kjører (§3). Testet kun sekvensielt i én prosess
(PÅ, AV, PÅ: `ua2a-sync-state.test.ts`), IKKE som ekte fler-prosess-drift (`NOT VERIFIED`). Anbefalt er likevel samme flagg på alle workere.

## 3. Hva flagget gjør

- **Versjonsgenvei.** Før `source.list()` leses én kort lesetransaksjon: ekstern id -> lagret versjon for levende dokumenter. Kilden svarer «uendret» uten å lese innholdet når markøren er byte-lik. Tjenesten godtar svaret KUN når dokumentet finnes (ikke tombstonet)
  under kildens egen identitet og den lagrede versjonen er byte-lik; ellers regnes posten som hoppet over (`skipped`, `version_mismatch`), aldri som «til stede» og aldri som tombstone-grunn. Sensitivitet, oppbevaring og sletteavtrykk vurderes uansett mot det LAGREDE innholdet. Entitetsindekseringen følger samme nøkkel som før (`innholdshash:uttrekkerversjon`): et «uendret»-svar er nær no-op, og en ny uttrekkerversjon eller et dokument som aldri ble indeksert (grafen slått på etterpå) bygges fra det LAGREDE innholdet (`ua2a-edges.test.ts`).
  - Drive: `modified_at`, størrelse, MIME (ingen ny leverandørlesing). Filsystem og Obsidian: størrelse og mtime; en fil endret de siste 5 sekundene (eller med mtime i fremtiden) får ingen markør og leses hver gang («racy»-vindu).
  - E-postvedlegg: vedleggs-id, størrelse og sideantall. Et vedlegg kan gi flere sidedokumenter: det hoppes over kun når HELE settet finnes under samme identitet. Kun rene uttrekk får markør. En vedleggs-id som gir en markør over 256 tegn (omtrent id-er fra 237 tegn) lagres ikke (`version_rejected`): vedlegget leses i sin helhet hver gang (trygt, bare dyrere).
  - En markør som er for lang (over 256 tegn) eller ligner en hemmelighet lagres ikke (`version_rejected`): posten leses i sin helhet neste gang.
- **Tvungen full lesing** minst hver `JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS` (og alltid når tilstanden er ugyldiggjort eller aldri har hatt en full lesing; også når målepunktet ligger mer enn 5 minutter i fremtiden: klokken har gått bakover). Det er dette som begrenser skaden hvis en leverandørs markør ikke endres ved en innholdsendring.
  - «Siste fulle lesing» flyttes kun av en kjøring som leste ALT innhold: ingen post feilet og ingen post ble forbigående hoppet over (`RATE_LIMIT`, `TRANSIENT_NETWORK`, `SOURCE_UNAVAILABLE`). En hoppet-over post er ikke lest, og dens lagrede innhold kan være utdatert mens markøren er uendret, så neste runde er da fortsatt en full lesing.
    En deterministisk hoppet-over post (f.eks. en filtype som ikke kan leses) hindrer ikke flyttingen.
- **Tilstanden committes i SAMME transaksjon som dokumentene** (optimistisk på `generation`): markøren/målepunktet flytter seg hvis og bare hvis postene er lagret. En krasj før commit gir samme arbeid igjen uten duplikater (identiteten er innholdshashen). To samtidige synker av samme kilde kan aldri begge flytte tilstanden.
- Dokumenter som er rørt av en synk UTEN tilstand (flagget var AV en periode) leses i sin helhet første gang flagget er på igjen (deres `last_synced_at` ligger etter målepunktet).

## 4. E-postinntak i deler (Q-24 pkt 4)

Med flagget PÅ deler `emailIngestHandler` vinduet i deler (standard 5 meldinger, valgbart 1-50 via `chunkMessages` i koden; ingen miljøvariabel) etter en deterministisk sortert meldingsliste (ÉN `list_messages`-kall per løp) og committer dokumentene og sjekkpunktet `ingest_checkpoint` i samme transaksjon per del.
Sjekkpunktet er `v1:<avtrykk>:<neste del>` der avtrykket er 16 bokstaver utledet av melding-/vedleggslisten (aldri en melding-id i klartekst); siste del lukker sjekkpunktet.

- **Gjenopptak:** kun når sjekkpunktet er åpent, ikke ugyldiggjort, har samme avtrykk og en del innenfor området; ellers startes det forfra (idempotent). Avbrudd i del 3 av 5 gir at del 1-2 ikke prosesseres på nytt (ingen ny nedlasting/OCR/embedding) og at sluttilstanden er lik en uavbrutt kjøring.
- **Tombstone** i en del er skopet til den delens meldinger (som før for hele vinduet: meldinger utenfor vinduet røres aldri).
- «Full lesing forfalt?» avgjøres ÉN gang per løp og gjelder alle delene; kun siste del flytter «siste fulle lesing».
- **Kjent avvik (begrenset):** etter et avbrudd regnes «forfalt?» ut på nytt fra tilstanden; en feil i en tidligere del av den avbrutte kjøringen huskes ikke. Et vedlegg som feilet har ikke noe lagret dokument og lastes uansett ned igjen neste gang.
  Beslektet: en forbigående hoppet-over post i en tidligere del av en tvunget full lesing utsetter ikke målepunktet (se §6, DEFERRED).
- Opptatt/konflikt/utilgjengelig tilstand kaster en fast feilkode (`email_ingest_sync_state_busy|conflict|unavailable`) slik at jobben prøves på nytt. Feiler selve listingen av vinduet, gjøres én vanlig synk som gir `failed: 1` med `error_class`.
- AV = nøyaktig dagens enkeltsynk (samme rapport, ingen tilstandsrader).

## 5. Inkrementell listing (kun mekanismen) og faktasjekkliste per leverandør

`KnowledgeSource.listIncremental(state)` er valgfri og brukes KUN med synk-tilstand på. Kontrakten (se `modules/knowledge/src/source.ts`):
`mode: "full"` = hele tilstanden som `list()` + en startmarkør tatt FØR listingen; `mode: "delta"` = kun endringer siden markøren (`records`, eksplisitt `deleted`) og behandles ALLTID som `listing: "partial"`: fravær tombstoner aldri. Poster tjenesten selv dropper (oppbevaringsfrist, sensitivitetstak) fjernes eksplisitt i et delta
(samme utfall som en full runde). Markøren flyttes kun sammen med dokumentene i samme transaksjon og ikke når en post feilet, en forbigående hoppet-over post finnes (`RATE_LIMIT`, `TRANSIENT_NETWORK`, `SOURCE_UNAVAILABLE`) eller et «uendret»-svar ble avvist; ved sidetak står markøren etter siste side som er lagret (`delta_more`: løperen fortsetter innen 30 min).
Utløpt/ugyldig markør = `KnowledgeSourceError("CURSOR_INVALID")`: markøren ugyldiggjøres, runden feiler UTEN tombstone, neste runde er en full listing. Full avstemming tvinges av samme intervall som i §3 (kilden får `cursor: null`). En markør som ikke kan lagres (lengde, hemmelighetsskann) velter ikke synken (`cursor_rejected`; neste runde er full).

**Ingen ekte kilde har delta-listing.** Før en leverandør kan kobles på må følgende leses fra leverandørens OFFISIELLE side (full URL + dato + sitat på høyst 25 ord i byggerapporten; et søkesammendrag er ikke verifisering) og aldri gjettes (D-41, D-64):

| # | Faktum som må bekreftes | Hvorfor det betyr noe |
|---|---|---|
| 1 | Endepunkt og metode for «endringer siden markør»; scope/rettighet som kreves (bekreftet mot den offisielle scope-listen) | D-41: maksimal nyttig kapabilitet med minste nødvendige scope |
| 2 | Hvordan startmarkøren hentes, og at den kan tas FØR full listing uten å miste endringer | `mode: "full"` må gi en trygg startmarkør |
| 3 | Parametre: sidestørrelse, filtre, hvilke felt som følger med endringen (innhold eller kun id?) | Avgjør om `records` kan fylles uten ekstra lesing |
| 4 | **Utløpssignal**: statuskode/feilkode/felt for utløpt eller ugyldig markør, og hvor lenge en markør lever | Mappes til `CURSOR_INVALID`; feil mapping gir stille tap |
| 5 | **Sletterapportering**: rapporteres slettinger eksplisitt? Gjelder papirkurv, flytting ut av omfanget og tapt tilgang som sletting? | `deleted` skal kun inneholde det leverandøren faktisk sier er borte |
| 6 | Paginering og sidetak: hva er markøren etter siste side som er med; er den monoton | `next_cursor` må peke NØYAKTIG forbi det svaret inneholder |
| 7 | Hva et delta IKKE dekker (rettighetsendringer, endringer i delte kataloger, filtrerte meldinger) | Det er dette den tvungne fulle avstemmingen må fange |
| 8 | Kvote og rategrense for delta-kall | Samme begrenser som listing |
| 9 | Kan samme endring komme to ganger eller ut av rekkefølge? | Trygt (innholdshash), men må være kjent |
| 10 | E-post: er vedleggs-id stabil mellom to `messages.get`-kall for samme melding og mellom meldinger? | Markøren for vedlegg (`att-v1`) bygger på det (se §7) |

Aktuelle leverandører (alle `NOT_BUILT` her): e-post (Gmail), Google Drive (filendringer), Google Calendar (kalender er dessuten ikke kunnskapskilde ennå). Status for hver: `BLOCKED_EXTERNAL` (credentials) og `NOT VERIFIED` (dokumentasjon ikke lest i denne økten).
Å sette sammen søkeuttrykk mot e-postleverandøren er også et leverandørfaktum og er ikke gjort.

## 6. Dokumenterte begrensninger

- Markørene er **leverandør- eller filsystemstyrte**: en skriver kan antas å kunne sette en Drive-fils `modifiedTime` (NOT VERIFIED), og verktøy som gjenoppretter mtime er usynlige for filsystemgenveien. Utdatert innhold er derfor avgrenset av `JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS` (standard 168 t), ikke av null.
- Et delta fanger ikke en post leverandøren stille glemmer (uten å rapportere sletting): den tombstones først av den tvungne fulle avstemmingen.
- En kilde som aldri gir en lagringsbar markør, eller som alltid har en forbigående hoppet-over post, får aldri delta (full lesing hver runde som i dag): synlig som `has_delta_cursor: false` i ferskhetsvisningen. En kilde som alltid har en forbigående hoppet-over post flytter heller aldri «siste fulle lesing» (§3): da er hver runde forfalt og
  leser alt (som uten flagget), synlig som `full_read: true` og et `full_listing_at` som blir stadig eldre (`null` kun hvis ingen full lesing noensinne er fullført).
- **E-postløpet i deler, forbigående hoppet-over post (DEFERRED):** tjenestens regel i §3 ser kun delen den selv kjører (og rapporten skiller ikke forbigående fra deterministiske hopp), så en forbigående hoppet-over post i en tvungen full lesing i e-postløpet utsetter ikke målepunktet når den ligger i en TIDLIGERE del enn den siste.
  Konsekvensen er begrenset til ett intervall (standard 168 t) og gjelder bare når leverandørens markør ikke endres av en innholdsendring; vedlegget leses i sin helhet igjen ved neste forfalne full lesing. Å lukke det ville krevd å observere hoppene per del og holde målepunktet, og da ville ETT vedlegg som alltid hoppes over forbigående
  (f.eks. et tomt vedlegg) stoppet målepunktet for hele postkassen så lenge det ligger i vinduet. Ikke gjort uten et bevisst valg, og uten nye felt eller typer i denne runden.
- **Forbigående tomt OCR-/vision-svar for en PDF-side (`vision_no_content_found`):** regnes som en ren utvinning, så sidene med innhold får markør og den tomme siden hentes ikke på nytt før neste tvungne full lesing (høyst ett intervall, standard 168 t). Uten flagget prøves den igjen hver runde. Et enkeltbilde uten innhold får ingen markør og prøves hver runde.
- Synk-tilstanden er en optimalisering, aldri sannhetskilden: slettet, ugyldiggjort eller aldri skrevet tilstand gir en full innholdslesing.
- `knowledge_sync_state` tar kildeinstans-id (kan bære en kontoetikett) og tidspunkter, aldri innhold; markørverdier skannes for hemmeligheter før lagring og vises aldri i logg eller i ferskhetsvisningen.
- Backup/restore: tilstanden er ikke med (§1); etter restore er første synk full.

## 7. NOT VERIFIED (kjøres av eieren eller i en senere økt)

Verifisert kun mot testdobler og embedded Postgres. Ikke gjort: ekte NAS-mappe (mtime-oppløsning og «racy»-vindu på NAS-filsystemet); ekte Drive-konto (at `modifiedTime`/størrelse endres ved ENHVER innholdsendring); ekte Office-filer og OCR-motor (UA2c, ikke bygget);
ekte e-postleverandør (at vedleggs-id er stabil mellom `messages.get`-kall, og at antall sider/størrelse er et pålitelig vedleggsavtrykk); at leverandørens delta-API oppfører seg som kontrakten i §5 forutsetter;
blandet drift (AV- og PÅ-worker samtidig) som ekte fler-prosess-drift (§2); den EKTE worker-prosessen som kjører e-postløpet i deler (§1: kun tekstvakt); samtidige synker fra to prosesser mot samme kilde (låsen er bevist med to tilkoblinger i samme prosess).
Anbefalt verifisering etter at flagget er slått på for en kilde: kjør to synker etter hverandre og se at andre kjøring har `unchanged_by_version` lik antall filer; endre én fil og se at kun den leses (`updated: 1`); slett en fil og se `tombstoned: 1`.

## 8. Bevis (tester)

`modules/knowledge/test/ua2a-sync-state-rls.test.ts` (RLS på tvers av tenant og rom som `postgres`-ikke-bypass-rolle), `ua2a-sync-state.test.ts` (port, optimistisk commit, to tilkoblinger, krasj før commit, låsen mot eksisterende dokumenter og låsnøkkelens fire dimensjoner), `ua2a-sync-tx-atomicity.test.ts` (de tre tilstands-commitene går gjennom dokument-transaksjonen: en feilet COMMIT gir ingen dokumenter og ingen tilstand), `ua2a-source-versions.test.ts` (alle kilder: 0 `read_document`-kall på uendret Drive-mappe, ett for endret, slettet tombstones),
`ua2a-runner-state.test.ts` (løperen), `ua2a-off-differential.test.ts` (AV = byte-lik `SyncReport`, `list()` uten argumenter, ingen berøring av ny tabell/kolonne, identisk setningsform mot base), `ua2a-email-chunks.test.ts` (deler, avbrudd, gjenopptak, OCR-sensitivitet mot ekte `ModelGateway`, kildens policy når selve synken),
`ua2a-incremental.test.ts` (falsk delta-kilde), `ua2a-edges.test.ts` (grensetilfeller funnet av mutasjonsrunden: ferskhet, delta-svarets form, feilet post/svar, tilstand som flytter seg mellom lesing og commit, romskoping bevist uten RLS, et «uendret»-svar mot en skriver utenfor synken, `known` utelater slettede dokumenter, «siste fulle lesing» flyttes ikke av en forbigående hoppet-over post, kildeidentitetens grenser),
`modules/erasure/test/wpua2a-sync-state-erasure.test.ts` (tilstanden slettes med tenant, rom og kildeinstans) og `modules/erasure/test/wpua2a-flow-composition.test.ts` (ende-til-ende i prosessen gjennom workerens ekte deler: full -> uendret -> endret -> krasj før commit -> gjenopptak -> erasure av ett dokument og av hele kilden).
Koblingen i `apps/api`: `apps/api/test/wpua2a-wiring.test.ts` (tekstvakt på `worker-main.ts` + fabrikkens adferd, AV som standard) og `apps/api/test/wpua2a-worker-flow.test.ts` (den EKTE `worker-main.ts` som egne prosesser mot embedded Postgres med runtime-rollen: flagget PÅ gir full lesing, versjonsmarkør og tilstandsrad;
flagget AV i en annen worker gir ingen sporbar forskjell; omstart hopper over uendrede filer; tilstanden er usynlig for en annen tenant).
Mutasjonsrunden (112 mutanter i `sync-state.ts`, `sync.ts`, `sync-runner.ts`, `email-ingest-handler.ts` og kildefilene): 110 drept; de to som lever er ekvivalente (en tilordning som aldri leses fordi delta-grenen returnerer først, og en dobbeltsjekk av «slettet» i to lag med samme utfall).
Fiksrunde 1 la til 35 mutanter (atomisiteten til tilstands-commitene, `known`-kartet, låsen og låsnøkkelen, «siste fulle lesing», kildeidentitetens grenser, kildens policy og avledet-merkelappen i slettplanen): alle drepte.
Vaktene på `main` som ble berørt: `config/security/isolation-matrix.json` kobler `knowledge_sync_state` til flaten `knowledge_retrieval` (MC8b-regel X5; `ua2a-sync-state-rls.test.ts` dekker tabellen), `config/security/retrieval-register.json` (hvitelistesymbolene), `modules/core/test/fixtures/secret-sink-baseline.json` (skrivingene), prosesseringsinventaret og slettekartleggingen (erasure) for den nye tabellen.
