# WP-DX3a - diagnoseindeks over hendelser (fingeravtrykk, treff, kanter)

**Status: BYGGET OG KOBLET i api-prosessen bak `JARVIS_DIAGNOSTIC_INDEX_ENABLED` (AV som standard). `DORMANT` og `NOT VERIFIED` på NAS/host.** Alt er testet hermetisk (embedded Postgres med FORCE RLS, syntetiske data);
ingenting er kjørt mot eierens miljø.

## 1. Hva den gjør

En intern, deterministisk prosjektor leser hendelser Jarvis allerede har (`incidents`, `incident_evidence`, `deployments`, `infra_executions`, `incident_repair_tasks`, `infra_recovery_actions`) og skriver tre AVLEDEDE tabeller
(migrasjon `251_diagnostic_index.sql`). Ingen modell, ingen verktøy, ingen ekstern virkning. Hendelsene endres aldri, ingenting merkes `VERIFIED`, og DX3 åpner aldri en hendelse.

| Tabell | Innhold |
|---|---|
| `fault_fingerprints` | ett avtrykk per (tenant, minneområde, signaturversjon, signatur); teller hvor mange hendelser som har hatt det |
| `incident_fingerprint_matches` | én treffrad per (hendelse, signaturversjon): `matched` eller `insufficient_features` (for få trekk; intet avtrykk) |
| `incident_edges` | pekere: `deployed_after`, `depends_on`, `repaired_by`, `retry_of`, `recurred_as`; alle `PROVISIONAL` |

Avtrykket i v1 er SHA-256 av (kilde, subjekt, feilklasse, komponent, feilkode, avhengighet). Flyktige felt (id-er, tidspunkter, tellere, sammendrag) og bygg/versjon inngår ikke.
For infra-eksekusjoner er subjektet `verktøy:handling:utfall:<mål-hash>`, der mål-hashen er de 16 første heks-tegnene av SHA-256 av målet i journalen (pid og starttid fjernes fra Postgres-økter; målet selv lagres aldri i diagnosetabellene):
samme tiltak på ulike mål gir ulike avtrykk. `first_seen_at`/`last_seen_at` er HENDELSENS tid (`incidents.opened_at` for den eldste og nyeste hendelsen med avtrykket), ikke når den ble indeksert.

## 2. Koblet og IKKE koblet

| Del | Status | Merknad |
|---|---|---|
| Migrasjon 251 | WIRED | kjøres av migrate-tjenesten; kun nye tabeller |
| Prosjektor og kobling i api-prosessen | WIRED bak flagget | `apps/api/src/diagnostic-index-wiring.ts`, én kall-linje i `main.ts`; stoppes ved SIGTERM |
| Sletting av minneområde/tenant | WIRED | treff og kanter kaskaderer fra hendelsen, avtrykk slettes av sletteplanen |
| Visning (rute, kontrollsenter) | IKKE koblet | egen pakke (DX4) |
| Worker-prosessen | IKKE koblet | leser ikke flagget og skriver ingenting |
| Flere tenanter | `DEFERRED` | kun eier-tenanten i `business`-rommet, samme som produsentene |
| `causal_parent`, `triggered_by` | `PARTIAL` | finnes i vokabularet, utledes ikke (krever årsaks-id-er) |
| Feilkode i avtrykket | `PARTIAL` | ingen produsent stempler en registrert feilkode ennå; feltet er tomt |
| Tilbakehold for etterlenkede kanter | `PARTIAL` | kun hendelser har tilbakeholdstid. En `repaired_by`-/`retry_of`-kant som ALLTID feiler prøves hver runde, og nok slike kanter først i bunken (minst en hel bunke) kan sulte de andre av samme type. Ingen kjent vei til en slik feil (oppslagene filtrerer etter databasens grenser) |
| `deployed_after` | `PARTIAL` | utledes kun for utrullingshendelser (andre kilder har intet repo) og peker på nyeste utrulling av repoet før det eldste beviset. Det kan være den FEILEDE utrullingen selv (avhengig av tidspresisjonen). Kanten er derfor IKKE en mistenkt årsak, og DX3b skal ikke bruke den som det |

## 3. Aktivering

1. Migrasjon 251 må være kjørt.
2. Sett i `.env`: `JARVIS_DIAGNOSTIC_INDEX_ENABLED=true` (kun eksakt `true` slår på). Valgfritt: `JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS` (5000-600000, standard 30000) og `JARVIS_DIAGNOSTIC_INDEX_BATCH`
   (1-500, standard 50). En ugyldig verdi med flagget PÅ stopper oppstarten (`jarvis-api startup_failed` med variabelnavnet).
3. Start api på nytt. Uten hendelser (produsentene AV og ingen manuelle hendelser) er det ingenting å indeksere.
4. Kontroller: loggen har `{"msg":"diagnostic_index_run",...}` (kun tall) når noe skjedde; en rolig runde er stille. `diagnostic_index_error` (feilklasse og eventuell SQLSTATE, aldri meldingen) betyr at
   runden feilet og prøves igjen neste intervall. `diagnostic_projection_failed` (hendelses-id, feilklasse og SQLSTATE) betyr at én hendelse ble hoppet over. ALLE feil behandles likt, også forbigående
   (vranglås, tidsavbrudd, tapt forbindelse): hendelsen som var i arbeid holdes tilbake i 10 minutter (kun i minnet, en omstart prøver den straks) og prøves så igjen etter de andre. SQLSTATE bare logges
   og styrer ingenting. `diagnostic_linking_failed` (antall feil, og feilklasse/SQLSTATE for den første) betyr at noe i etterlenkingen av `repaired_by`/`retry_of` feilet: et oppslag som feiler stopper bare
   sin kanttype, en kant som feiler bare seg selv, og feiler revisjonssporet, rulles rundens etterlenkede kanter tilbake. Treffene står uansett, og det prøves igjen neste runde.
   Revisjonsspor: `diagnostic.*` i `audit_events` (kun id-er).

## 4. Slik leses resultatet

- Samme avtrykk betyr «samme sted og samme slags svikt», ikke «samme årsak».
- En kant er en korrelasjon eller en fremmednøkkel-referanse, aldri bevis for årsak.
- `recurred_as` går fra en LØST hendelse til en nyere med samme avtrykk, og lages også når den eldre indekseres sist (etter en feil). Da kan den nyere ha MER ENN ÉN innkommende kant (for eksempel X→B
  i tillegg til A→B, fordi B ble indeksert mens A ventet, og fant X). Kanter slettes ikke (append-only), så X→B blir stående. Holdes flere på rad tilbake, kan en hendelse også få to utgående kanter
  (A→C ved siden av A→B): les kantene som «kom igjen etter», ikke som en lineær kjede.
- En hendelse som gjenåpnes innen incident-domenets 24-timers vindu er samme hendelse: avtrykkstelleren øker kun for NYE hendelser.
- En manuell hendelse uten `dedupe_key` gir `insufficient_features` med hensikt.
- Treffraden skrives én gang per signaturversjon, og `deployed_after` utledes bare da: en utrulling som registreres ETTER at hendelsen er vurdert gir ingen kant. `repaired_by` og `retry_of` ettersamles.
- Ny signaturversjon (kodeendring) gir nye treff og avtrykk ved siden av de gamle.

## 5. Sletting og personvern

Radene er avledet av hendelsene og inneholder ingen fritekst, titler eller sammendrag: kun koder, referanser (jobb-, sjekk-, SLO-, tilkoblings- og kjørings-id-er, `repo@ref`, Sentry-issue-nummer, hash av et infra-mål) og tidspunkter.
Sletting av et minneområde eller en tenant fjerner dem.

Ved personsletting BEHOLDES avtrykk, treff og kanter. Begrunnelse: de har ingen personbundne data (ingen person-kolonne og ingen fritekst), og de er avledet av hendelsene, som selv beholdes ved personsletting
(virksomhetens delte data). Kilden beholdes, så avledningen beholdes; slettes hendelsene (minneområde- eller tenant-sletting), forsvinner den med dem.

## 6. Rollback

Fjern flagget (eller sett noe annet enn `true`) og start api på nytt. Prosjektoren starter ikke, og ingen timer, lytter eller loggline opprettes. Tabellene blir stående urørt og leses av ingenting
(migrasjonen er expand-only og rulles ikke tilbake).

## 7. Må verifiseres på NAS/host (`NOT VERIFIED`)

Migrasjon 251 på den virkelige databasen; at variablene når api-containeren; at en virkelig hendelse får avtrykk og at et gjentak telles; loggutskriften; og belastningen på databasen over tid.
