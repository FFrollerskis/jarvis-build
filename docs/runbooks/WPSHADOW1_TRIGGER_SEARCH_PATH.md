# WP-SHADOW1: fast `search_path` på INVOKER-triggerfunksjoner (sikkerhetsherding)

**Status (2026-12-03): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES 16, uavhengig reviewet - IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.** Migrasjon **290**. Ingen flagg, ingen ny tabell, ingen datainnhold endres. Funn fra MC5a review A (I1) og MC2 delta-review A (D1).
Statusord: LUKKET HER / DEFERRED / NOT VERIFIED. «LUKKET HER» gjelder skygging av tabeller/typer i triggerfunksjonene og `evolution_ledger_verify()`, ikke app-SQL i poolede sesjoner (se §3).

## 1. Hva som var galt

Postgres søker skjemaet `pg_temp` FØRST for relasjoner (tabeller, visninger) og typer, og retten til å lage midlertidige tabeller (`TEMP` på databasen) er et PUBLIC-privilegium. En trigger- eller vaktfunksjon som kjører med innkallerens rettigheter (SECURITY INVOKER) og leser eller skriver en tabell uten skjemakvalifisering slår derfor tabellnavnet opp via sesjonens `search_path`. En innkaller som kan kjøre SQL i sin egen sesjon (en kompromittert eller feilbrukt runtime-rolle) kan skygge tabellen med en temp-tabell, og vakten leser eller skriver i en tabell KALLEREN eier.

Påvist mot ekte Postgres i `wpshadow1-trigger-search-path` (seksjon B, mot funksjoner uten lås) og av den uavhengige revieweren:
- `jarvis_devices_kind_guard` skriver revisjonsraden `device.kind_changed` i en skygget `audit_events`: enhetstypen endres, og den ekte revisjonen mangler.
- `evolution_ledger_before_insert` leser kjedehodet fra en skygget `evolution_change_ledger`: en rad lagres med forfalsket `seq`/`prev_hash` og `evolution_ledger_verify()` melder brutt kjede.
- Revieweren viste det samme mot `incidents_status_requires_transition` (status endres uten ekte overgangsrad), `incident_diagnoses_verified_needs_evidence` (VERIFIED uten bevis) og `incident_transitions_guard_delete` (en append-only-rad slettes).

Reell angrepsflate har de ca. 9 funksjonene som slår opp en relasjon (ledger x2, incident x3, devices-kind, marketing, org-livssyklus x2). De øvrige (ca. 25) leser bare `NEW`/`OLD` og får låsen som ren herding. `jarvis_org_lifecycle_*` kan ikke utnyttes fra runtime-rollen (ingen UPDATE på `organizations`: forsvar i dybden); `marketing_command_executed_guard` er ikke kjørt som angrep. Ingen av vaktene er SECURITY DEFINER, så skyggen virker bare i innkallerens egen sesjon, men det er nettopp den sesjonen vaktene skal binde. SECURITY DEFINER-funksjonene har allerede fast `search_path` (migrasjon 064 og egne definisjoner); MC2 sine to INSERT-vakter og vision-triggerne har det i sin egen definisjon.

Hva låsen IKKE stopper: at runtime-rollen selv setter `jarvis.*`-brytere (for eksempel `jarvis.device_kind_change`, som den lovlige stien også gjør), og skygging i app-SQL i poolede sesjoner (poolen rydder ikke temp-objekter; `REVOKE TEMP` er DEFERRED, §3).

## 2. Hva som er gjort (LUKKET HER)

`290_trigger_function_search_path.sql`: en regel, ikke en liste. En `DO`-løkke setter `SET search_path = pg_catalog, public, pg_temp` på hver plpgsql-triggerfunksjon i `public` som er SECURITY INVOKER, ikke eies av en utvidelse og ikke allerede har nøyaktig denne låsen (34 på main). `pg_catalog` først (systemfunksjoner og -operatorer kan ikke overstyres), `pg_temp` SIST (temp-objekter søkes aldri før de ekte), kun `public` imellom (alle appens tabeller ligger der, så atferden er uendret; alle 34 kropper er lest). I tillegg låses `evolution_ledger_verify()` (kan kalles av runtime, leser hash-kjeden). Løkka er idempotent; feiler en `ALTER` (for eksempel manglende eierskap) feiler hele migrasjonen og rulles tilbake (fail closed).

**Rekkefølge på en eksisterende database (viktig):** løkka dekker triggerfunksjonene som finnes når 290 kjører. På en FRISK database (eller når flere migrasjoner anvendes i samme kjøring) er det alle. På en EKSISTERENDE database anvender migratoren ventende filer i navnerekkefølge, så en senere migrasjon med LAVERE nummer enn 290 kjøres ETTER 290, løkka kjører ikke igjen, og `CREATE OR REPLACE FUNCTION` uten `SET` mister låsen. Derfor må hver NY trigger-/SECURITY DEFINER-funksjon bære `SET search_path = pg_catalog, public, pg_temp` i sin egen definisjon (WP-MC5a sin migrasjon 173 gjør det for sin triggerfunksjon).

Vaktene i `wpshadow1-trigger-search-path` (alle mot ekte Postgres):
- **A (katalog):** over den ferdig migrerte databasen feller enhver triggerfunksjon eller SECURITY DEFINER-funksjon uten lås (pg_catalog først, pg_temp sist), og enhver annen ulåst funksjon som ikke står på den eksplisitte, begrunnede listen (nøklet på hele signaturen). En utdatert listeoppføring feller også; de fire migrasjonshjelperne på listen assertes IKKE kjørbare for runtime-rollen.
- **E (rekkefølge, dynamisk):** alle migrasjonene spilles av med en event-trigger som logger `proconfig` ved hver `CREATE FUNCTION` (også inne i `DO`/`EXECUTE`, uavhengig av syntaks: sitert navn, `RETURNS pg_catalog.trigger`, `RETURNS TABLE`, klausuler etter kroppen). De 44 eldre ulåste opprettelsene står i en lukket liste (`navn#nr`) som aldri skal vokse; en ny ulåst trigger-/DEFINER-opprettelse, eller en ny `CREATE OR REPLACE` av en gammel, feller testen. Dette dekker rekkefølgehullet over (vakt A ser bare sluttilstanden på en frisk database, der 290 reparerer alt).

Vakt A overlapper delvis MC8a `definer_search_path` og `remediation-2-schema-invariants` for DEFINER-funksjoner; trigger-regelen og opprettelsesloggen er nye.

## 3. Bevisst utenfor (ærlig)

| Funksjon | Hvorfor ikke låst |
|---|---|
| `cosine_sim` | ren matematikk på to arrays, ingen relasjoner; kalles per rad i likhetssøk (funksjonsnivå-SET koster per kall) |
| `ledger_at_text`, `ledger_entry_hash` | rene SQL-funksjoner (IMMUTABLE), ingen relasjoner |
| `jarvis_scope_fk`, `jarvis_scope_fk_named`, `jarvis_scope_fk_preflight`, `jarvis_knowledge_space_preflight` | migrasjonshjelpere (`REVOKE ALL ... FROM PUBLIC`; assertert ikke kjørbare for `jarvis_app`): kjøres kun av admin under migrering |

- **DEFERRED: `REVOKE TEMP ON DATABASE <db> FROM PUBLIC`.** Ville fjernet hele angrepsklassen på rettighetsnivå (også for app-SQL i poolede sesjoner og for funksjoner som ikke er triggere), men krever at man vet hvilke roller og verktøy som bruker temp-tabeller (`ops/memory/invalidate-subjects.sql` gjør det, som admin) og at migreringsrollen eier databasen. Kjent som valgfri i MC2-runbooken §11. Foreslått som egen, liten pakke etter at eieren har bekreftet rollene på NAS-en.
- Låsen forhindrer skygging av TABELLER og TYPER. `pg_temp` søkes aldri implisitt for funksjoner og operatorer (bekreftet av reviewer), så de var aldri en vei; `pg_catalog` først hindrer også at en funksjon i `public` overstyrer en systemfunksjon. En rolle- eller database-innstilling av `search_path` overstyrer ikke funksjonens egen `SET` (bekreftet).
- En funksjon med `SET`-klausul kan ikke inlines og setter GUC-en per kall: målt av reviewer til ca. +0,7 mikrosekund per kall i en isolert radtrigger og innenfor støy på en ekte `events`-innsetting (grov måling på delt maskin; ikke lasttestet, NOT VERIFIED). Tabeller som skrives ofte med triggere: `events` (`events_stamp_tx`), `tool_executions` (`tool_executions_guard`).

## 4. Slik verifiserer eieren på NAS-en (NOT VERIFIED)

Etter `git pull` og `docker compose ... up -d --build` (migrate anvender 290; ingen atferdsendring):

```sql
-- skal returnere 0 rader (alle triggerfunksjoner og alle DEFINER-funksjoner har lås)
SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public' AND p.prokind = 'f' AND (p.prorettype = 'trigger'::regtype OR p.prosecdef)
   AND NOT (coalesce(p.proconfig, '{}') @> ARRAY['search_path=pg_catalog, public, pg_temp']);
-- skal gi 'search_path=pg_catalog, public, pg_temp'
SELECT proconfig FROM pg_proc WHERE proname = 'evolution_ledger_verify';
```

Kjør spørringen også etter hver senere migrering (en ny, ulåst triggerfunksjon fanges av testene i CI, men NAS-databasen er den som teller). Feiler 290 med «must be owner of function»: migreringsrollen eier ikke funksjonene; da stopper hele migrasjonen (ingenting er delvis anvendt), og eierskapet må rettes først.

Rollback: ingen nødvendig (atferden er uendret). Skulle en trigger-/DEFINER-funksjon trenge en annen lås, er veien en NY migrasjon (`ALTER FUNCTION ... SET search_path = ...`) OG en endring av vaktene (A og E godtar bare den kanoniske låsen, og en trigger/DEFINER kan ikke skjules bak listen over bevisst ulåste funksjoner).

## 5. Tester og mutanter

`modules/core/test/wpshadow1-trigger-search-path.test.ts` (mot ekte embedded Postgres): A katalogvakten (positiv/negativ kontroll av selve sjekken, den migrerte databasen, utdatert liste, kjørbarhet for runtime, idempotens), B angrepet er ekte mot en ulåst funksjon (simulert med `RESET search_path`) og lukket av migrasjonen, C lovlige baner uendret, D løkka er en generell regel (ny ulåst, feil-låst og feil-rekkefølge triggerfunksjon låses; en SECURITY DEFINER-funksjon røres ikke), E rekkefølgevakten (event-trigger-logg over alle migrasjonene, kontroll mot ti syntakser inkludert `DO`/`EXECUTE`). Mutantene står i PR-teksten (driver/katalog utenfor repoet).

## 6. Hva som IKKE er gjort

Ingen endring av funksjonskropper (ingen skjemakvalifisering av SQL i funksjonene: låsen er enklere å vakte og gjelder også fremtidige endringer av kroppen). Ingen endring av appens egen SQL. Ingen lasttest. Ikke kjørt mot NAS-ens Postgres (rolle-/eierforhold, `TEMP`-privilegiet i produksjon). Ingen WIN1252-klynge (kun statisk tegnsjekk og `d124`).
