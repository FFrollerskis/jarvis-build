# WP-SECFIX5 - proveniens over tid (taint som overlever turgrensen)

**Status: BYGGET OG KOBLET (`WIRED`) i api-prosessen (samtalemotoren, jobbleveringene, minneuttrekket) og i verktøylaget, IKKE VERIFISERT (`NOT VERIFIED`) på eierens NAS/host.** Alt under er testet mot embedded Postgres og mot den EKTE `ConversationEngine`, `MeshToolExecutor`, `MessageStore` og `MemoryWriter`; ingen produksjonskjøring, ingen ekte leverandørkall, ingen ekte enhet er brukt. Ingen flagg (kontrollen er alltid på), én migrasjon (304, kun nye kolonner), ingen ny tabell, rute, jobb eller avhengighet. Hva som IKKE er dekket står i §8 (`DEFERRED`/`PARTIAL`).

## 1. Hva var hullet, og hva er bygget

Taint (`TurnTaint`) levde bare i minnet i ÉN tur. Proveniensen fulgte ikke med til historikken, jobbleveringene, minneuttrekket eller talte turer. Dette arbeidet fører proveniensen videre og lagrer den på meldingsraden.

| Punkt | Kapabilitet | Status | Test |
|---|---|---|---|
| P1 | Meldingsraden bærer proveniens (`tainted`, `taint_sources`, `spoken`, migrasjon 304). Assistentsvar fra en tainted tur lagres merket; jobbleveringer lagres ALLTID merket | WIRED | `modules/core/test/secfix5-messages-provenance.test.ts`, `apps/api/test/secfix5-provenance-flow.test.ts`, `apps/api/test/secfix5-job-delivery.test.ts`, og mot den EKTE `main.ts` (egen prosess): `apps/api/test/secfix5-flow-composition.test.ts` F1/F3 |
| P2 | Neste tur starter tainted når historikken som sendes til modellen inneholder en merket rad (`history_taint:<kilde>`); `tasks.delegate_background_task` krever bekreftelse også i turen etter en innboks-lesing | WIRED | `apps/api/test/secfix5-provenance-flow.test.ts` |
| P3 | `TurnContext.user_message` (eierens rå, betrodde melding) fylles aldri med modellskrevet jobbtekst; bakgrunnsturen har egen opprinnelse (`message_origin: "job_prompt"`); `owner_stated` settes bare for `owner_typed` | WIRED | `modules/tool-gateway/test/secfix5-turn-origin.test.ts` |
| P4 | Samtaleuttrekket til minnet: (a) `tracesToOwnerText` bruker SAMME funksjon (`ownerTextSupports`) som `memory.propose` i en ren tur (antall, andel og e-postadresser/lenker), men er strengere på tall: hvert tall, uansett lengde, må være eierens, også i et nytt emne; (b) en kandidat som ikke består går til KARANTENE (forslag eieren kan godkjenne), ikke til aktivt minne og ikke stille forkastet; (c) assistentsvar fra merkede rader og jobbleveringer sendes aldri som `recent_turns` til uttrekket | WIRED | `modules/memory/test/secfix5-trace-support.test.ts`, `secfix5-extraction-quarantine.test.ts`, `secfix5-extraction-eval.test.ts`, `apps/api/test/secfix5-provenance-flow.test.ts` |
| P5 | Måling mot minne-evalen før/etter P4 (tall i rapporten; ingen bryter) | WIRED (syntetisk korpus), live-eval `BLOCKED_EXTERNAL` | `modules/memory/test/secfix5-extraction-eval.test.ts` |
| P6 | En `restricted`-lås satt ETTER at executoren ble laget når turkopien executoren leser (delt ved referanse, ikke øyeblikksbilde) | WIRED (var et reelt hull) | `modules/tool-gateway/test/secfix5-turn-origin.test.ts` (E) og pinnen i `apps/api/test/d367-memory-proposals-route.test.ts` |
| P7 | `delegate_code_task` (spesialistdelegering) er fortsatt ikke koblet: vakttest feller ENHVER kaller i `src` (tillatt-listen er tom; en fremtidig kaller må føres inn bevisst, etter en navngitt beslutning, og må i tillegg gå via `MeshToolExecutor`) | WIRED (CI-port) | `modules/model-gateway/test/secfix5-specialist-unwired.test.ts` |
| P8 | `memory.search` beholder `internal` fordi aktivt minne er rent (P4) OG sammendragene aldri bygger på ubetrodd/karantenert minne | WIRED | `modules/memory/test/secfix5-summary-provenance.test.ts` |
| P9 | Leveringssveipet henter KUN eierens egne ferdige jobber (`owner_person_id`-filter); en annen persons jobb leveres, claimes og varsles ikke | WIRED; per-person leveringssti `DEFERRED` (§8) | `apps/api/test/secfix5-job-delivery.test.ts`, `apps/api/test/secfix5-flow-composition.test.ts` F1/F6 |
| P10 | En tale-tur er merket `spoken` på raden og regnes av samtaleuttrekket som IKKE eier-skrevet (alle kandidater til karantene til eieren bekrefter på en skrevet flate); `owner_stated` settes aldri fra en talt tur; en talt brukerrad i historikken gir tainted tur; en talt bakgrunnsbestilling kjører alltid lokalt | WIRED | `apps/api/test/secfix5-provenance-flow.test.ts`, `modules/core/test/secfix5-messages-provenance.test.ts`, `modules/tool-gateway/test/secfix5-turn-origin.test.ts`, og mot den EKTE `main.ts`: `apps/api/test/secfix5-flow-composition.test.ts` F2/F5 |

## 2. Hva som merkes (raden i `messages`)

| Rad | `tainted` | `taint_sources` | `spoken` |
|---|---|---|---|
| Eierens egen skrevne melding (web, Telegram, dashbord) | `false` | `{}` | `false` |
| Eierens melding på talekanalen | `false` | `{}` | `true` |
| Assistentsvar fra en ren tur | `false` | `{}` | `false` |
| Assistentsvar fra en tur som leste ubetrodd innhold (verktøyoutput eller en merket rad i historikken) | `true` | verktøy-id-er (`<tjeneste>.<handling>`) | `false` |
| Assistentsvar på talekanalen | `true` | `input:voice` (pluss eventuelle verktøy-id-er) | `true` |
| Jobblevering (ferdig, feilet, avbrutt eller låst) | ALLTID `true` | `tasks.job_delivery` | `false` |
| Hurtigbanens jobbstatus når et jobbresultat vises | `true` | `tasks.get_task_status` | `false` |
| Hurtigbanens «status»/«hva er galt med deg» (selvdiagnosen gjengir verktøyoutput) | `true` | `executive.get_self_diagnosis` | `false` |
| Rader skrevet før migrasjon 304 | `false` (kolonnestandard) | `{}` | `false` |

`taint_sources` inneholder KUN verktøy-id-er eller `input:<flate>`, aldri rå tekst: formen sjekkes i `MessageStore.save` (maks 16 kilder, `CHECK`-begrensning i databasen). En rad med kilder er alltid `tainted`. `spoken` utledes inne i `MessageStore.save` fra `identity.channel === "voice"`; en kaller kan ikke sette eller kreve den. App-rollen har bare INSERT på de tre kolonnene (ingen UPDATE): et merke kan ikke fjernes av en feil i appen.

Merking er fail-closed: oppgir en kaller taint uten gyldige kilder, merkes raden likevel `tainted` (med tom kildeliste).

## 3. Hva eieren ser

- **Bekreftelseskortet** (en handling som krever bekreftelse i en tainted tur) har feltet `taint_note`: «Bygger på ubetrodd innhold fra <kilde>». Kommer taint fra en merket rad i historikken, står det « (tidligere i samtalen)» (alle kilder gamle) eller « (delvis tidligere i samtalen)». En talt tur nevner «taletranskripsjon».
- **Karantene-forslag** fra samtaleuttrekket (§4) ligger sammen med alle andre forslag i dashbordets minneliste (`POST /memory/proposals`, handlingene `list_proposals`, `approve_proposal`, `reject_proposal`; D-367). Modellen har ikke disse handlingene på sin verktøyflate: den kan aldri godkjenne sine egne forslag. Listen viser de 50 nyeste og oppgir totalt antall åpne (`total_open`; dashbordet skriver «Viser de N nyeste av M forslag»).
- **Jobbstatus og avbryt** («jobbstatus <id>», «avbryt jobb <id>») gjelder bare eierens egne jobber; en annen persons jobb i samme tenant svares med «fant ikke».
- Det kommer INGEN melding i chatten om at et faktum gikk til karantene (`PARTIAL`: eieren må åpne forslagslisten).

## 4. Karantene-forslag: slik godkjennes de

1. Samtaleuttrekket legger en kandidat i karantene i tre tilfeller: (a) kandidaten kan ikke spores til eierens egne ord (`tracesToOwnerText`): innholdet må ha minst to betydningsbærende ord (alle, når det bare har ett) og minst 60 % av dem i eierens ytring; HVERT tall, uansett lengde, i innholdet og i et nytt emne må være skrevet av eieren (et tall eieren skrev med ord, dekker ikke sifre); en dato må være den samme datoen og et klokkeslett eierens; e-postadresser og lenker må finnes i eierens tekst; innhold med tegn uten synlig form eller tall-tegn utenom 0-9 dekkes aldri; (b) hele turen var talt (`spoken`): alle kandidater, uten et ordsporingskrav og uten verbatim-episode; (c) kilden var allerede ubetrodd (innlimt innhold). Nøkkelord, entitetsnavn og tidsuttrykk med tall eieren ikke skrev, tas ikke med.
2. Forslaget har status `quarantined`, tillitsnivå `untrusted` og en egen kilde (`<session_id>:quarantine` eller `<session_id>:spoken`), så det aldri arver tilliten til den betrodde samtalekilden. Det brukes ikke av gjenfinningen og ikke av sammendragene før det er godkjent.
3. Eieren åpner dashbordets minneliste og velger **godkjenn** (`approve_proposal` = `promoteFromQuarantine`, klasse B via Policy Gateway: raden blir `active`, tillit `internal`, embedding skrives, revisjonshendelse `memory.promoted`) eller **avvis** (`reject_proposal`: raden blir `invalidated`, revisjonshendelse `memory.rejected`).
4. Et forslag fra en talt tur kan altså først bli minne når eieren selv godkjenner det på en skrevet flate (dashbordet). Godkjenn og avvis gjelder bare forslagets egen person.
5. Køen holdes ryddig: likt innhold for samme emne gir ikke et nytt forslag. Innhold eieren har avvist, eller som er trukket, kommer ikke tilbake for det emnet fra en usikker kilde (ubetrodd eller lav konfidens), heller ikke etter at emnet har fått ny verdi. Nytt usikkert innhold mot en trukket rad blir et eget forslag, og den trukne raden står urørt. Sier eieren selv nøyaktig det samme i en betrodd tur, blir karantene-raden aktiv. Det finnes et tak på 100 åpne forslag per person, tenant og minneområde (`MAX_OPEN_PROPOSALS`, konstant): over taket lagres ingenting (utfallet `DROPPED`, revisjonsrad `memory.proposal_dropped` uten innhold) til eieren har behandlet forslag.
6. `memory.propose` med eierens uttrykte ønske (`owner_stated`): i en tainted tur (også uten taint-tilstand) må ALLE ord i innholdet, uansett lengde, være eierens (bøyning godtas, «brukeren»/«eieren» trenger ikke stå der), de samme nektelsesordene må finnes i begge, og hvert tall i innholdet OG emnet må være skrevet av eieren. I en ren tur gjelder andelskravet i punkt 1 med en mildere tallregel: tall med minst fire sifre må stå i meldingen, kortere tall og ett klokkeslett kan omskrives, en dato godtas når årstallet står der, og emnet kontrolleres ikke.

## 5. Autoritetsmodell (hva som håndheves i deterministisk kode)

- **Merket rad i historikken gir tainted tur** (`resolveTurnRouting` leser merkene i de siste 20 radene FØR D-384-oppdelingen, `markHistoryTaint` rett etter ruting og FØR modellkallet). Eksakt `tainted === true` teller; en rad som mangler eller har uleselige kilder gir `history_taint:unknown` (fail-closed).
- **Taint forplanter seg**: et svar fra en tur som startet tainted lagres selv merket (`taintProvenanceOf` tar med `history_taint:`-kildene). Se konsekvensen i §7.
- **Opprinnelsen til turens melding** (`TurnContext.message_origin`): `owner_typed` (skrevne flater), `spoken` (talekanalen), `job_prompt` (bakgrunnsturen). `owner_stated` på `memory.propose` krever `owner_typed`. Bakgrunnsturens `user_message` er tom; modellskrevet jobbtekst er aldri «eierens melding». Eneste produksjonsleser av `user_message` er `owner_stated`-sjekken i `mesh-bridge.ts`.
- **Executorens turvisning** (`viewWithoutOwnerMessage`): en levende visning (`Object.create(turn, ...)`) som skjuler eierteksten, ikke en kopi. Dermed når en `restricted`-lås satt etter at executoren ble laget også kallet (revisjonens «Ikke lest»-punkt om turkopien: ANTATT hull før dette arbeidet, nå bevist med test og rettet).
- **Felles sporingskrav** (`modules/memory/src/owner-support.ts`): `MIN_SUPPORTED_TOKENS = 2` (aldri mer enn antall ord i innholdet) og `MIN_SUPPORT_RATIO = 0.6`, pluss tall/datoer/e-post/lenker, brukt av både `ownerStatesMemory` (verktøy) og `tracesToOwnerText` (uttrekk). Uttrekket krever alltid hvert tall; `ownerStatesMemory` krever det i en tainted tur, sammen med alle ord (andel 1,0) og like nektelser. Teksten sammenlignes NFKC-normalisert.
- **Overskriving av et minne** tilskriver verdien den NYE kilden (`memory_items.source_id`); revisjonsraden `memory.update` oppgir den forrige. Forslagslisten, taket, eksporten og gjenfinningens kildevisning følger den nye kilden, og konsolideringen av gamle episoder (kun samtalekilder) tar ikke lenger med en episode som eieren siden har sagt på nytt via verktøy.
- **Hurtigbanens bakgrunnsbestilling fra tale**: jobben får aldri sky-ruting eller eier-merket jobbtekst (`owner_direct`); svaret sier at sky-jobber startes ved å skrive i chatten. Frasen hurtigrutes bare når den står først eller sist i setningen (etter fyllord); ellers går setningen til en vanlig modelltur. Skrevet tekst er uendret.
- **Sammendrag**: `generateDaily` leser aldri rader med `trust_level = 'untrusted'`; karantenerader (`status = 'quarantined'`) er uansett utenfor.
- **Leveringssveipet** filtrerer på `owner_person_id` (§1, P9). En levering som aldri kan lykkes (data- eller integritetsfeil, f.eks. økten finnes ikke) prøves ikke igjen og får revisjonsraden `chat_job.delivery_undeliverable` uten innhold; jobbstatus viser da `delivered: false` og `delivery_failed: true` (ingen melding i chatten, `PARTIAL`), og den blokkerer ikke leveranser bak seg. Forbigående feil, også et kast mens leveringen bygges, frigir jobben, og den prøves på nytt.

## 6. Data, tabeller og tilgang

Migrasjon `304_messages_provenance.sql` (additiv, forover-kun): `messages.tainted boolean NOT NULL DEFAULT false`, `messages.taint_sources text[] NOT NULL DEFAULT '{}'`, `messages.spoken boolean NOT NULL DEFAULT false`, to `CHECK`-begrensninger (kilder krever `tainted`; maks 16 kilder). RLS og `messages_tenant_isolation` er uendret. Ingen ny tabell, derfor ingen endring i slettedekningen (`d395`). CI-kildekartet (`wpci0-source-map`): de tre nye kolonnene er BEVISST «ikke lest» (standard avslag, `DELIBERATELY_UNREAD` i vakten), fordi de er proveniens og ikke læringsdata; kontrakten `task-family.ts` er uendret. Vil CI-/HF6-eieren la læring utelate merkede turer, må kolonnene bevisst bli features (en kontraktsendring). Raden er eid av `core.conversation` i programindeksen (`state_store.migrations`). Gamle rader og alle umerkede turer er `false`/`{}`, atferden er som før.

## 7. Kjente avveininger (les dette før produksjon)

1. **Taint blir «klistrende» i en sesjon.** En sesjon er eierens kontinuerlige samtale på tvers av kanaler, og det finnes ingen «ny samtale»-handling. Leser én tur ubetrodd innhold, lagres svaret merket; neste tur starter tainted og lagrer svaret merket, og slik videre så lenge en merket rad ligger i de siste 20 radene. **I praksis varer merket resten av økten:** hver ny merket svarrad, hver jobblevering og hvert talt innlegg fornyer vinduet. Hurtigbanen (deterministiske svar uten modell, f.eks. «hjelp») leser aldri historikken og lagrer svaret umerket. Konsekvenser i en tainted tur:
   - alle handlinger som krever bekreftelse i en tainted tur (klasse C/D, utgående, betalt, ekstern skriving, delegering til bakgrunnsjobb) får en NY, bundet eierbekreftelse, og kortet får `taint_note`;
   - masseskriving som ikke får plass på bekreftelseskortet (filinnhold og regnearkverdier over ca. 4000 tegn) AVVISES helt (`bulk_blocked_by_taint`), ikke bare bekreftet;
   - ren chat, lese-verktøy, `memory.propose` og minnesøk er uendret.
   Dette er trygt (fail-closed), men kan oppleves som mye friksjon. Valget om klistrende merke er lead/eier sitt; en eier-initiert grense («ny samtale») er egen oppfølging og er IKKE bygget.
2. **Sporingskravet koster treff.** På et syntetisk korpus (63 saker, ikke ekte samtaler) beholdt forrige regel 34 av 35 legitime fakta som aktivt minne (97 %), dagens regel 30 av 35 (86 %); de fem øvrige går til karantene som forslag i stedet for å tapes (et faktum uten betydningsbærende ord, omskrevne fakta og tall eieren skrev med ord). Fremmede kandidater i korpuset havnet alle i karantene. Den strenge regelen for `owner_stated` i en tainted tur koster mer: et forslag som omskriver eierens ord, blir et karantene-forslag, og med klistrende merke (punkt 1) gjelder det resten av økten.
3. **Kjent begrensning:** sporingskravet er en ord- og tallkontroll, ikke en forståelse av innholdet (i korpusets blandede gruppe ble én av tre aktivt minne). Ordrekkefølge og nektelsers rekkevidde kontrolleres ikke, og skilletegn inne i et tall teller ikke (1,5 og 15 regnes som samme tall).
4. **Tale: «i bakgrunnen» først eller sist starter en jobb.** Regelen skiller ikke en bestilling fra en setning som tilfeldigvis slutter eller begynner slik, f.eks. «vi har TV-en på i bakgrunnen»: den starter en lokal bakgrunnsjobb (aldri i skyen). Den kan stoppes med «avbryt jobb <id>». Bekreftelse før en talt bestilling er `DEFERRED` (§8).

## 8. Ikke dekket (`DEFERRED`/`PARTIAL`)

| Hull | Status | Hva som mangler |
|---|---|---|
| En annen persons ferdige jobb leveres ikke av eierens sveip (P9) | DEFERRED | En per-person leveringssti: et sveip med den personens identitet og varslingskanal. Inntil da blir jobben liggende uten `delivered_at`. |
| Rader skrevet før migrasjon 304 | PARTIAL | Gamle jobbleveringer og gamle svar bærer ikke merke; de teller som rene. |
| Telegram-talemeldinger | NOT_BUILT | Kjent begrensning: kun talekanalen (`voice`) merkes `spoken`. |
| Innlimt innhold i eierens egen skrevne melding | PARTIAL | Innlimt tekst (`pasted`) går fortsatt via den eksisterende ubetrodde-kilde-regelen, ikke via radmerket. |
| `INVALIDATE`-kandidater fra uttrekket | uendret | De er kun gyldige mot et eksisterende minne med samme emne og behandles som før; de får ikke ordsporingskravet. |
| Verbatim-episoder for talt tekst | NOT_BUILT | En talt tur gir ingen episode og ingen hint; bare karantene-forslag. |
| Ekko-beskyttelse i voice-gateway (en enhet er ikke en taler) | utenfor dette arbeidet | Eget arbeid (`SECFIX10`). Her er bare radmerket og uttrekksreglene bygget. |
| Sky-variant av ruting | PARTIAL | Bruker det samme (overmengde-)vinduet for historikktaint; ikke egen måling. |
| Modellturer og LLM-uttrekk gjennom den EKTE `main.ts` | PARTIAL | Flyttesten (`secfix5-flow-composition`) har ingen modell: den viser at leveringen, radmerkene og `spoken` er koblet i `main.ts`, men taint-fastholdelsen i modellturer og karantene-uttrekket er bare bevist med den EKTE motoren og det EKTE skrivelaget mot et manusert uttrekk/modell (`secfix5-provenance-flow`). |
| Bekreftelse før en talt bakgrunnsbestilling (lokal jobb) | DEFERRED | Jobben starter uten kort, som for skrevet tekst; talerbevis/ekko er eget arbeid (`SECFIX10`). |
| Eier-initiert kontekstgrense («ny samtale») | NOT_BUILT | Egen oppfølgingspakke (§7.1). |
| Live embedding-/uttrekkseval mot ekte modell | BLOCKED_EXTERNAL | Kun det syntetiske korpuset er kjørt. |

## 9. Eierens trinn på NAS (alt `NOT VERIFIED`)

1. Rull ut migrasjon 304 (`pnpm run db:migrate` i api-containeren; kun nye kolonner). Kontroller i `psql`: `\d messages` viser `tainted`, `taint_sources`, `spoken`.
2. Få Jarvis til å lese en e-post eller et støtteresultat via chat, og be deretter om en handling som krever bekreftelse (f.eks. «legg en avtale i kalenderen i morgen klokken ti»). Kortet skal nå ha `taint_note` med «(tidligere i samtalen)» også i turen ETTER lesingen.
3. La en bakgrunnsjobb bli ferdig. Leveringen i chatten skal ha `tainted = true` og `taint_sources = {tasks.job_delivery}`: `SELECT role, tainted, taint_sources FROM messages ORDER BY created_at DESC LIMIT 5;`
4. Si noe til Jarvis via mikrofonen («husk at …»). Raden skal ha `spoken = true`; ingenting skal bli aktivt minne uten at du har godkjent forslaget i dashbordets minneliste.
5. Si det samme skrevet; det skal bli aktivt minne direkte (eierens egne ord).
6. Be via mikrofonen om en bakgrunnsjobb. Jobben skal kjøre på lokal modell, og svaret skal si at sky-jobber startes ved å skrive i chatten.

## 10. Rollback / bryter

Ingen bryter: kontrollen er alltid på (`MC8b`-prinsippet: en sikkerhetskontroll uten av-knapp). Rollback er å rulle tilbake api-koden til forrige versjon; migrasjon 304 er additiv og forover-kun, og eldre kode ignorerer kolonnene (men taint overlever da ikke turgrensen). Kolonnene fjernes ikke.

## 11. Testkommandoer

- DB-tester kjører som postgres-brukeren. Alle nye filer: `pnpm exec vitest run modules/core/test/secfix5-messages-provenance.test.ts modules/memory/test/secfix5-trace-support.test.ts modules/memory/test/secfix5-support-rules.test.ts modules/memory/test/secfix5-number-rules.test.ts modules/memory/test/secfix5-extraction-quarantine.test.ts modules/memory/test/secfix5-extraction-eval.test.ts modules/memory/test/secfix5-summary-provenance.test.ts modules/memory/test/secfix5-quarantine-hygiene.test.ts modules/tool-gateway/test/secfix5-turn-origin.test.ts modules/tool-gateway/test/secfix5-taint-owner-stated.test.ts modules/model-gateway/test/secfix5-specialist-unwired.test.ts apps/api/test/secfix5-provenance-flow.test.ts apps/api/test/secfix5-job-delivery.test.ts apps/api/test/secfix5-background-origin-pin.test.ts apps/api/test/secfix5-flow-composition.test.ts` (den siste starter `main.ts` som egen prosess mot embedded Postgres, ca. 25 s etter oppstart)
- Bevisst oppdaterte pinner (endret oppførsel, ikke løsnet): `wpn1-engine-guard`, `wpn1-job-delivery`, `wpn1-job-status`, `wpn1-confirmation-path`, `wpn1-flag-off-differential`, `wpn1-message-store-sql`, `mc8b-context-retrieval-isolation`, `wpci0-source-map` (kolonnene `tainted`, `taint_sources`, `spoken` ført som bevisst ikke lest), `memory-search-wiring`, `d367-memory-proposals-route`, `llm-extraction`, `memory` (en usikker kilde mot et trukket faktum gir nå et eget forslag i stedet for å gjenbruke raden), `secret-sink-baseline.json` (meldingsskriving 3 til 4: den nye INSERT-grenen kjører etter samme hemmelighetsskanning).
