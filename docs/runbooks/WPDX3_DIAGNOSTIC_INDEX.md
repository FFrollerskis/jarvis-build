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

## 3. Aktivering

1. Migrasjon 251 må være kjørt.
2. Sett i `.env`: `JARVIS_DIAGNOSTIC_INDEX_ENABLED=true` (kun eksakt `true` slår på). Valgfritt: `JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS` (5000-600000, standard 30000) og `JARVIS_DIAGNOSTIC_INDEX_BATCH`
   (1-500, standard 50). En ugyldig verdi med flagget PÅ stopper oppstarten (`jarvis-api startup_failed` med variabelnavnet).
3. Start api på nytt. Uten hendelser (produsentene AV og ingen manuelle hendelser) er det ingenting å indeksere.
4. Kontroller: loggen har `{"msg":"diagnostic_index_run",...}` (kun tall) når noe skjedde; en rolig runde er stille. `diagnostic_index_error` (feilklasse og eventuell SQLSTATE, aldri meldingen) betyr at
   runden feilet og prøves igjen neste intervall; `diagnostic_projection_failed` (hendelses-id og feilklasse) betyr at én hendelse ble hoppet over og prøves igjen. Revisjonsspor: `diagnostic.*` i `audit_events` (kun id-er).

## 4. Slik leses resultatet

- Samme avtrykk betyr «samme sted og samme slags svikt», ikke «samme årsak».
- En kant er en korrelasjon eller en fremmednøkkel-referanse, aldri bevis for årsak.
- En hendelse som gjenåpnes innen incident-domenets 24-timers vindu er samme hendelse: avtrykkstelleren øker kun for NYE hendelser.
- En manuell hendelse uten `dedupe_key` gir `insufficient_features` med hensikt.
- Treffraden skrives én gang per signaturversjon, og `deployed_after` utledes bare da: en utrulling som registreres ETTER at hendelsen er vurdert gir ingen kant. `repaired_by` og `retry_of` ettersamles.
- Ny signaturversjon (kodeendring) gir nye treff og avtrykk ved siden av de gamle.

## 5. Sletting og personvern

Radene er avledet av hendelsene og inneholder ingen fritekst, titler eller sammendrag: kun koder, referanser (jobb-, sjekk-, SLO-, tilkoblings- og kjørings-id-er, `repo@ref`, Sentry-issue-nummer) og tidspunkter.
Sletting av et minneområde eller en tenant fjerner dem. Ved personsletting følger de samme regel som hendelsene (delte virksomhetsdata, ikke persondata om en enkeltperson).

## 6. Rollback

Fjern flagget (eller sett noe annet enn `true`) og start api på nytt. Prosjektoren starter ikke, og ingen timer, lytter eller loggline opprettes. Tabellene blir stående urørt og leses av ingenting
(migrasjonen er expand-only og rulles ikke tilbake).

## 7. Må verifiseres på NAS/host (`NOT VERIFIED`)

Migrasjon 251 på den virkelige databasen; at variablene når api-containeren; at en virkelig hendelse får avtrykk og at et gjentak telles; loggutskriften; og belastningen på databasen over tid.
