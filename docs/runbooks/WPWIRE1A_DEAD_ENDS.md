# WP-WIRE1a: døde ender - hva som er koblet, fjernet og fryst

**Status: BYGGET OG TESTET HERMETISK MOT EKTE (EMBEDDED) POSTGRES. IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.** Ingen ekte leverandør eller modell er kalt.

## Hva som er gjort

| Funn | Før | Etter | Bevis |
|---|---|---|---|
| 10. Enhetsregisterets «oppfriskning» | `PgDeviceRegistry.refresh()` var tom, men ble kalt ved oppstart og hvert 30. sekund | metoden, tidtakeren og jobbraden `device-registry-refresh` er fjernet; en tilbakekalt enhet avvises umiddelbart som før (registeret har ingen mellomlagring) | `modules/core/test/remediation-2-device-revocation-session.test.ts` (A5), `apps/api/test/drive-runtime-wiring.test.ts` |
| 7. Hendelsesprodusentene | aldri startet i noen test | flyttest med de ekte tjenestene og ekte `main.ts` (flagg PÅ og AV); ingen produksjonskode endret | `apps/api/test/wpwire1a-incident-producers-flight.test.ts` |
| 9. Gammel minne-eksport (`MemoryExporter`) | bygget, aldri kalt, skrev klartekst til en målmappe uten redaksjon | fjernet; eksporten skjer på eierruten, og den kan leveres som Markdown-filer bak `JARVIS_MEMORY_EXPORT_MARKDOWN` | `apps/api/test/wpwire1a-memory-export-{markdown,flight}.test.ts`, `modules/memory/test/export-markdown.test.ts` |
| 8. Policy-journalen | skrevet (med sluk `db`), men aldri lest | Autoritet-senteret viser tellinger og de siste avslagene bak `JARVIS_CONTROL_POLICY_JOURNAL`, kun i eierens signerte HTTP-rute (aldri til en modell) | `apps/api/test/wpwire1a-policy-journal{,-db,-flight,-model-flight}.test.ts` |
| 3. Den personlige kontekstmotoren | ikke koblet; waiverne uten eier, utløp 2027-03-31 | **FRYST**: `pending_work` `WP-CTX1` i `config/program/components/ua.context.json`; waiverne `context-engine` og `context-observations-writer` eies av `WP-CTX1` til 2027-12-31; ingen kodeendring | `modules/system/test/guard/` |
| 11. Ubrukt skjema og gammelt minneskjema | waivet | **BEHOLDES**: ingen `DROP`, ingen endring (`unused-schema-*` til 2027-12-31, `legacy-memory-*` til 2027-06-30) | - |

## Flagg

| Variabel | Standard | PÅ | AV |
|---|---|---|---|
| `JARVIS_MEMORY_EXPORT_MARKDOWN` | AV | kun eksakt `on`; kun api; krever `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on` | feltet `format` på `POST /owner/memory-data` avvises som ukjent, akkurat som før |
| `JARVIS_CONTROL_POLICY_JOURNAL` | AV | kun eksakt `on`; kun api; virker bare med `JARVIS_POLICY_AUDIT_SINK=db` | Autoritet-senteret er uendret og gjør ingen spørring mot journalen |

Funn 10 og 7 har ingen flagg: funn 10 fjerner en tom operasjon, funn 7 legger bare til tester.

Én endring uten flagg utover funnene: Autoritet-senteret viser ikke lenger finans-nødbryteren til en skymodell (`restrictFinance`, samme konvensjon som Sikkerhet-senteret); siden og en lokal modell får den som før.

## Policy-journalen i Autoritet-senteret

Egen seksjon sist i senteret, **kun i eierens signerte HTTP-rute** (`POST /control/center` med `center: "authority"` og oversikten `POST /control/centers`):

- antall `ALLOW`/`DENY` siste 24 timer og 7 døgn, og de 40 vanligste kombinasjonene av avgjørelse, grunnkode og risikoklasse (flere sies det fra om);
- de 20 nyeste avslagene: tidspunkt, verktøy, handling, klasse, grunnkode, aktørtype (`person`/`system`) og prosess;
- grunnkodene vises med samme grense som Policy Gateway bruker utad: avslag fra authority v2 / klasse D v2 som de grove kodene (`approval_not_authorized`, `action_not_permitted`, ...), aldri den lagrede detaljkoden; kombinasjoner som da blir like slås sammen med summerte tellere;
- `person_id`, `session_id`, `task_id` og `trace_id` selekteres aldri; all tekst redigeres for hemmeligheter, styretegn fjernes og lengden kuttes;
- avslag er policyens normale virkemåte, så status er `OK`; journalen kan ha hull hvis sluket var under mottrykk (se «Varig policy-journal»);
- kan journalen ikke leses, står seksjonen som ukjent uten feiltekst.

**Journalen går aldri inn i et modellsvar**, verken til en skymodell eller en lokal modell og uansett `JARVIS_RESTRICTED_CONTEXT_GUARD`. Modellen kan fortsatt lese Autoritet-senteret ellers (det eksisterende lesende verktøyet), men seksjonen bygges (og journalen spørres) kun når ruten selv sier at svaret går rett til eieren (`resultAudience: "owner_http"`, satt ett sted i `server.ts`); uten det nektes den som standard.

## Markdown-eksporten (`format: "markdown"`)

Bare eieren med signert enhet (samme port og step-up som JSON-eksporten). Eksportøren leser og redigerer som før (hemmelighetsskanner, tak per seksjon, per felt og totalt, `health` kun med `include_health`); visningen er en ren funksjon over resultatet:

- `oversikt.md` (omfang, tak, tellere, utelatte områder og filliste) og én fil per seksjon; rader fra `health`-området går til `<seksjon>.helse.md` og blandes aldri med andre. Kildene har ingen egen områdekolonne: en kilde som bare helserader peker på går til `sources.helse.md` (en kilde som også brukes av andre områder står i `sources.md`);
- revisjonsraden `memory_data.exported` bærer formen (`json`/`markdown`) når Markdown-valget er PÅ; uten flagget er raden som før;
- all lagret tekst står i kodeblokker med flere bakover-apostrofer enn den lengste rekken i innholdet, så bildelenker, rå HTML, lenker og forsøk på å lukke blokken aldri tolkes;
- usynlige tegn vises synlig (for eksempel `<U+202E>`, `<U+200B>` og `<U+FE00>`): styretegn (unntatt tab og linjeskift), formattegn, linje- og avsnittsskilletegnene U+2028/U+2029, alle tegn Unicode regner som «default ignorable» (variantvelgere, fyllere, tag-blokken), U+2800, mellomromsvariantene U+2000-U+200A og U+205F og de blanke fylltegnene U+16FE4 og U+1D159. Vanlige mellomrom som U+00A0, U+1680, U+202F og U+3000 står rått. Tre slags står også rått: VS15/VS16 rett etter en emoji eller et tastetegn (0-9 # *), den første variantvelgeren rett etter et Han-tegn og ZWJ mellom to emoji. Vanlige emoji (familie, hudtone, tastetegn, landflagg) vises derfor uendret, mens flagg bygget av tag-tegn (England, Skottland, Wales), ZWNJ og andre tegnvarianter vises med koder. Unntakene og de rå mellomrommene har en restkapasitet for skjult informasjon (`DEFERRED`): etter et Han-tegn inntil én byte per tegn, slik at lang kinesisk eller japansk tekst kan bære like mye skjult som synlig; visningen er ingen garanti mot all skjuling;
- JSON-eksporten er uendret;
- avkortede seksjoner står som «Avkortet: ja»;
- svaret returneres i minnet: ingen fil skrives på disk og ingenting sendes ut.

Samtaletekst er ikke med (samme avgrensning som JSON-eksporten, som oppgir den i `excluded`). Den gamle eksporten skrev også samtaler til disk; den funksjonen var aldri koblet til noen kaller, og periodisk fileksport er `DEFERRED`.

## Tilbakerulling

Sett `JARVIS_MEMORY_EXPORT_MARKDOWN` og/eller `JARVIS_CONTROL_POLICY_JOURNAL` tilbake til tom verdi og start api på nytt: ruten og senteret oppfører seg nøyaktig som før (merket `resultAudience` i kallet har ingen virkning uten journalen). Ingen migrasjon, ingen datasletting. Fjernede filer og registerrader kan hentes tilbake fra git (de hadde ingen virkning i drift).

## IKKE VERIFIED

- Ikke kjørt på NAS-en eller mot produksjonsdatabasen.
- Ingen ekte modell eller leverandør er involvert; Markdown-filene er ikke åpnet i en ekte Markdown-leser (bevisene bruker CommonMarks regel for kodeblokker i en testhjelper).

## Det som IKKE er koblet (DEFERRED)

Utenfor denne pakken: funn 1 (WP-DX1b), funn 5 (`business_units`), funn 6 (programindeksen for `core.erasure`), funn 12, alle punktene i del b, periodisk fileksport og kontekstsamling.

Innsamling av personlig kontekst (funn 3) er en ny behandling av personopplysninger og krever en vurdering av personvernkonsekvenser (DPIA) og eierens beslutning før noe kobles inn; `JARVIS_PERSONAL_CONTEXT` har ingen effekt.

Merk til del b: det daglige situasjonssveipet går kun gjennom `business`-tenanter (`modules/core/src/services/tenant-catalog.ts`, INCIDENT_LIFECYCLE), mens standard oppsett gir eieren en `person`-tenant. Med person-tenant når hendelsene fra produsentene oppmerksomhetskøen bare via signalveien: `JARVIS_SITUATION_SIGNALS=on` og `JARVIS_SITUATION_INCIDENTS=on`, `JARVIS_STEPUP_CHANNEL_BINDING=enforce` (uten den har signalflagget ingen effekt) og et abonnement på `incident`-kilden (eksisterende oppførsel, ikke endret her).
