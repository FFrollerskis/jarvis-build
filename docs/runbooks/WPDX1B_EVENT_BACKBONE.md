# WP-DX1b del a - hendelsesbærebjelken: `TaskCompleted`, konsumenten `ci.experience-ledger`, helse og eierens kontroll

**Status: BYGGET og KOBLET (`WIRED`) i api og worker bak `JARVIS_EVENT_BACKBONE`, AV som standard. IKKE VERIFISERT (`NOT VERIFIED`) på NAS eller i drift.**
Alt er testet mot embedded Postgres (`apps/api/test/wpdx1b-*.test.ts`), og flyten er kjørt med `main.ts` og `worker-main.ts` som egne prosesser (`modules/system/test/wpdx1b-flow.test.ts`). Utboksen selv (kontrakt, lagring, levering) er WP-DX1a: `docs/runbooks/WPDX1_EVENT_ENVELOPE_OUTBOX.md`.

## 1. Hva som er koblet og ikke

| Del | Status | Hvor |
|---|---|---|
| Produsent av `TaskCompleted` | WIRED (flagg) | køens overgang til terminal status (`complete`, siste forsøk som feiler, avbrudd) i api og worker, i SAMME transaksjon som jobbraden |
| Konsument `ci.experience-ledger` (vekker erfaringsregisteret) | WIRED (flagg og `JARVIS_CI_EXPERIENCE=true`) | api, hvert 15. sekund, under nødbremsen (jobb `experience-event-consumer`) |
| Vakthundsjekk `event_consumer_lag` | WIRED (flagg) | worker (kun lesing) |
| Eier-CLI `status` og `skip` | WIRED (kjøres manuelt) | `apps/api/src/event-consumers-main.ts` |
| Øvrige produsenter (gateway, server, samtale, modellkall, planlegger), korrelasjonsbæreren (`JARVIS_CORRELATION_V2`) og flere konsumenter | IKKE BYGGET (del b) | - |
| Hendelser for eksterne organisasjoner | `DEFERRED` | kun eierens egne tenanter |
| Jobber gjort terminale inne i `claim_next_task` (forgiftede jobber) eller av slettingen | `DEFERRED` | ingen hendelse; erfaringsregisteret leser fortsatt jobbraden |
| HTTP-rute for `skip` | `DEFERRED` | kun kommandolinjen |
| Markører bundet til klyngeidentitet, overvåking av eldste åpne transaksjon, øvd NAS-gjenoppretting | `DEFERRED` | se §6 og §7 |
| Oppbevaring/sletting av `events` | IKKE BYGGET | `events` er append-only og vokser |

## 2. Slå på og rulle tilbake

- `JARVIS_EVENT_BACKBONE=on` (kun eksakt `on`; usatt, tom og `off` er av; ALT ANNET stopper oppstarten). Variabelen går til `api` og `worker` (samme `.env`).
- Konsumenten krever i tillegg `JARVIS_CI_EXPERIENCE=true`. Er kun hendelsesbærebjelken på, skrives hendelser som ingen leser (api logger `event_consumers_idle`).
- **Rollback: fjern variabelen (eller sett `off`) og start `api` og `worker` på nytt.** Da skrives ingen nye hendelser og køen kjører nøyaktig samme SQL som før. Hendelser og markører blir liggende (append-only).
  Slås flagget på igjen, fortsetter konsumenten fra markøren; jobber som ble ferdige mens det var av får ingen hendelse, men erfaringsregisteret leser dem fortsatt (kildene er sannheten).
- Slår du av BARE erfaringsregisteret etter at konsumenten har kjørt, blir markøren stående og vakthunden varsler om etterslep etter en time: slå av begge, eller ha begge på.

## 3. Hva en hendelse inneholder

`TaskCompleted` (registrert type, eier `core.event-transport`, kilde og komponent `core.tasks`, aktør `service:core.tasks`, tillit `internal`), med minneområdet jobben hører til:
`task_family`, `outcome` (`UNKNOWN` ved fullført, `FAILED`, `ABORTED`), `outcome_ref` (`task` og jobb-id), `risk_class` (familiens tak; ukjent er `D`) og `completed_at` (databasens sluttidspunkt).
Aldri mål, resultat, feiltekst, kontrakt eller annen tekst. Spor- og span-id avledes av jobb-id og status, og samme overgang gir samme `dedupe_key` (`task:<id>:<status>`), så et nytt forsøk gir ingen ny hendelse.
`events.person_id` er tom for en tjenesteaktør (WP-DX1a setter den kun for `user:`-aktører): personen nås via `task_id`.

**Utvalget** er erfaringsregisterets (WP-CI1a) regler i samme rekkefølge, og «ingen hendelse» betyr: slettet (tømt) jobb, jobb merket begrenset (bestilt fra en låst tur eller med merkede rader, eller resultat merket begrenset), begrenset innhold i resultat eller feiltekst,
helse, gjest eller ukjent minneområde, en fullført sletting (person eller område) etter at jobben ble opprettet, en utelatt oppgavefamilie, og alle tenanter som ikke er eierens.
Hendelser beholdes etter en sletting (append-only), men bærer kun referanser og lukkede verdier; slettingen tømmer jobben direkte i databasen og gir ingen hendelse.

**En feil i produsenten rører aldri jobben:** den kjører i et eget savepoint med statement-grense 5 s og låsgrense 2 s. Feiler den, rulles kun hendelsen tilbake, jobben fullføres, og loggen får en lukket kode
(`task_terminal_hook_failed`, `task_event_rejected`, `task_event_conflict` eller `task_event_skipped`). En treg database kan forsinke jobbfullføringen med de sekundene, aldri stoppe den.

## 4. Drift

- Konsumenten er en **vekker**, ikke sannhetskilden: den kvitterer alle hendelser, og på `TaskCompleted` og `CorrectionReceived` kjører den prosjektoren én gang. Femminuttersløkken går uendret.
- **Nødbremsen:** runden hoppes over (`sweep_skipped_kill_switch`, jobb `experience-event-consumer`) og markøren står. Etter 60 minutter varsler vakthunden (bevisst).
- **Blokkering:** en hendelse som ikke lar seg lese (ugyldig konvolutt, feil komponent, digest som ikke stemmer) eller en feil i leveringen stopper konsumenten på hendelsen. Logg `event_consumer_blocked` (id, forsøk, feilklasse),
  nye forsøk etter 15 s, 30 s, 60 s og så videre (høyst én time mellom forsøk), og ALDRI auto-hopp.
- **Varsler** (`event_consumer_lag`, høyst hver 6. time ved uendret tilstand): blokkert (warning), eldste ikke-leverte hendelse eldre enn 60 minutter (warning), xid-regresjon etter en logisk restore (critical).

## 5. Kommandolinjen

```bash
docker compose --env-file .env -f infra/local/docker-compose.yml run --rm --no-deps -T api \
  node --experimental-transform-types apps/api/src/event-consumers-main.ts status --tenant tenant-<slug>

docker compose --env-file .env -f infra/local/docker-compose.yml run --rm --no-deps -T api \
  node --experimental-transform-types apps/api/src/event-consumers-main.ts skip --tenant tenant-<slug> \
  --consumer ci.experience-ledger --event-id <uuid> --reason "<hvorfor>" --confirm <samme uuid>
```

- `status` viser flagget (`on`, `off`, `invalid`), markøren, blokkeringen og antall og alder på ventende hendelser. Kun id-er, tall og koder.
- `skip` virker bare når konsumenten står blokkert på NØYAKTIG den hendelsen. Uten `--confirm <event-id>` er det en tørrkjøring. Eierens person-id må være medlem i tenanten.
  Hoppet auditeres i samme transaksjon (`event.consumer_skipped`: eierens person-id, begrunnelsen, hendelsen, forsøk og feilklasse) og kan ikke angres. Begrunnelsen er én linje (høyst 500 tegn) uten hemmeligheter.
- Exit-koder: 0 ok (også tørrkjøring), 2 bruksfeil, 3 uventet feil (kun navn og kode), 4 nektet, ikke blokkert eller opptatt.
- For `ci.experience-ledger` er et hopp ufarlig for data: prosjektoren leser kildene uansett. Undersøk likevel raden først; en digest som ikke stemmer betyr at raden er endret eller ødelagt.

## 6. Etter en gjenoppretting (logisk restore til ny klynge)

Kjør `WPDX1_EVENT_ENVELOPE_OUTBOX.md` §6 (normaliser `events.tx_id` og markøren) **FØR `api` og `worker` startes med flagget på**. For `ci.experience-ledger` er oppskrift 1 (nullstill og gjenta) trygg: konsumenten er en vekker.
Glemmes det, leverer ingenting, og vakthunden varsler `xid-regresjon` (kun når konsumenten har en markør). Produsentene skriver fortsatt, og de nye hendelsene skal normaliseres sammen med de gamle.

## 7. Kjente begrensninger

- En konsument som aldri har startet har ingen markør og varsles ikke (f.eks. erfaringsregisteret av).
- Ved første oppstart begynner konsumenten fra starten av loggen og kvitterer hele historikken (2000 hendelser pr 15 s; eldre v1-rader leses oppgradert). En rad som ikke kan leses blokkerer og må hoppes over med `skip`.
  Til historikken er tømt kan vakthunden gi ett etterslepsvarsel; det samme etter en lengre pause med flagget av.
- En lang åpen transaksjon holder leveringen tilbake for alle konsumenter (WP-DX1a §9); det synes kun som etterslep etter 60 minutter.
- En jobb-id som ikke kan representeres i en konvolutt gir ingen hendelse (`task_event_skipped`).
- Ingen oppbevaringsjobb for `events`; ingen binding av markører til klyngeidentitet.
- **NOT VERIFIED:** flagget PÅ mot NAS-Postgres og produksjonsrollen, worker-containeren, Telegram-leveringen av varselet, ytelse under last og en øvd restore av en ekte backup.
