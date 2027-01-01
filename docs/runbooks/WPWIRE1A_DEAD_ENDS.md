# WP-WIRE1a: døde ender - hva som er koblet, fjernet og fryst

**Status: BYGGET OG TESTET HERMETISK MOT EKTE (EMBEDDED) POSTGRES. IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.** Ingen ekte leverandør eller modell er kalt.

## Hva som er gjort

| Funn | Før | Etter | Bevis |
|---|---|---|---|
| 10. Enhetsregisterets «oppfriskning» | `PgDeviceRegistry.refresh()` var tom, men ble kalt ved oppstart og hvert 30. sekund | metoden, tidtakeren og jobbraden `device-registry-refresh` er fjernet; en tilbakekalt enhet avvises umiddelbart som før (registeret har ingen mellomlagring) | `modules/core/test/remediation-2-device-revocation-session.test.ts` (A5), `apps/api/test/drive-runtime-wiring.test.ts` |
| 7. Hendelsesprodusentene | aldri startet i noen test | flyttest med de ekte tjenestene og ekte `main.ts` (flagg PÅ og AV); ingen produksjonskode endret | `apps/api/test/wpwire1a-incident-producers-flight.test.ts` |
| 9. Gammel minne-eksport (`MemoryExporter`) | bygget, aldri kalt, skrev klartekst til en målmappe uten redaksjon | fjernet; eksporten skjer på eierruten, og den kan leveres som Markdown-filer bak `JARVIS_MEMORY_EXPORT_MARKDOWN` | `apps/api/test/wpwire1a-memory-export-{markdown,flight}.test.ts`, `modules/memory/test/export-markdown.test.ts` |
| 8. Policy-journalen | skrevet (med sluk `db`), men aldri lest | Autoritet-senteret viser tellinger og de siste avslagene bak `JARVIS_CONTROL_POLICY_JOURNAL` | `apps/api/test/wpwire1a-policy-journal{,-db,-flight}.test.ts` |
| 3. Den personlige kontekstmotoren | ikke koblet; waiverne uten eier, utløp 2027-03-31 | **FRYST**: `pending_work` `WP-CTX1` i `config/program/components/ua.context.json`; waiverne `context-engine` og `context-observations-writer` eies av `WP-CTX1` til 2027-12-31; ingen kodeendring | `modules/system/test/guard/` |
| 11. Ubrukt skjema og gammelt minneskjema | waivet | **BEHOLDES**: ingen `DROP`, ingen endring (`unused-schema-*` til 2027-12-31, `legacy-memory-*` til 2027-06-30) | - |

## Flagg

| Variabel | Standard | PÅ | AV |
|---|---|---|---|
| `JARVIS_MEMORY_EXPORT_MARKDOWN` | AV | kun eksakt `on`; kun api; krever `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on` | feltet `format` på `POST /owner/memory-data` avvises som ukjent, akkurat som før |
| `JARVIS_CONTROL_POLICY_JOURNAL` | AV | kun eksakt `on`; kun api; virker bare med `JARVIS_POLICY_AUDIT_SINK=db` | Autoritet-senteret er uendret og gjør ingen spørring mot journalen |

Funn 10 og 7 har ingen flagg: funn 10 fjerner en tom operasjon, funn 7 legger bare til tester.

## Policy-journalen i Autoritet-senteret

Egen seksjon sist i senteret, bare for den som alt får senteret (suveren eier fra signert enhetsøkt):

- antall `ALLOW`/`DENY` siste 24 timer og 7 døgn, og de 40 vanligste kombinasjonene av avgjørelse, grunnkode og risikoklasse (flere sies det fra om);
- de 20 nyeste avslagene: tidspunkt, verktøy, handling, klasse, grunnkode, aktørtype (`person`/`system`) og prosess;
- `person_id`, `session_id`, `task_id` og `trace_id` selekteres aldri; all tekst redigeres for hemmeligheter, styretegn fjernes og lengden kuttes;
- avslag er policyens normale virkemåte, så status er `OK`; journalen kan ha hull hvis sluket var under mottrykk (se «Varig policy-journal»);
- kan journalen ikke leses, står seksjonen som ukjent uten feiltekst.

Senteret leveres i tillegg til en modell gjennom det eksisterende lesende verktøyet for senteret; med begrenset-vakten (`JARVIS_RESTRICTED_CONTEXT_GUARD`) holdes hele Autoritet-senteret tilbake fra en skymodell, som før.

## Markdown-eksporten (`format: "markdown"`)

Bare eieren med signert enhet (samme port og step-up som JSON-eksporten). Eksportøren leser og redigerer som før (hemmelighetsskanner, tak per seksjon, per felt og totalt, `health` kun med `include_health`); visningen er en ren funksjon over resultatet:

- `oversikt.md` (omfang, tak, tellere, utelatte områder og filliste) og én fil per seksjon; rader fra `health`-området går til `<seksjon>.helse.md` og blandes aldri med andre;
- all lagret tekst står i kodeblokker med flere bakover-apostrofer enn den lengste rekken i innholdet, så bildelenker, rå HTML, lenker og forsøk på å lukke blokken aldri tolkes; styretegn og tekstretningstegn vises synlig (for eksempel `<U+202E>`);
- avkortede seksjoner står som «Avkortet: ja»;
- svaret returneres i minnet: ingen fil skrives på disk og ingenting sendes ut.

Samtaletekst er ikke med (samme avgrensning som JSON-eksporten, som oppgir den i `excluded`). Den gamle eksporten skrev også samtaler til disk; den funksjonen var aldri koblet til noen kaller, og periodisk fileksport er `DEFERRED`.

## Tilbakerulling

Sett `JARVIS_MEMORY_EXPORT_MARKDOWN` og/eller `JARVIS_CONTROL_POLICY_JOURNAL` tilbake til tom verdi og start api på nytt: ruten og senteret oppfører seg nøyaktig som før. Ingen migrasjon, ingen datasletting. Fjernede filer og registerrader kan hentes tilbake fra git (de hadde ingen virkning i drift).

## IKKE VERIFIED

- Ikke kjørt på NAS-en eller mot produksjonsdatabasen.
- Ingen ekte modell eller leverandør er involvert; Markdown-filene er ikke åpnet i en ekte Markdown-leser (bevisene bruker CommonMarks regel for kodeblokker i en testhjelper).

## Det som IKKE er koblet (DEFERRED)

Utenfor denne pakken: funn 1 (WP-DX1b), funn 5 (`business_units`), funn 6 (programindeksen for `core.erasure`), funn 12, alle punktene i del b, periodisk fileksport og kontekstsamling.

Innsamling av personlig kontekst (funn 3) er en ny behandling av personopplysninger og krever en vurdering av personvernkonsekvenser (DPIA) og eierens beslutning før noe kobles inn; `JARVIS_PERSONAL_CONTEXT` har ingen effekt.

Merk til del b: med standard oppsett har eieren en `person`-tenant, mens situasjonssveipet bare går gjennom `business`-tenanter (`modules/core/src/services/tenant-catalog.ts`, INCIDENT_LIFECYCLE). Hendelser fra produsentene når derfor ikke oppmerksomhetskøen i det oppsettet (eksisterende oppførsel, ikke endret her).
