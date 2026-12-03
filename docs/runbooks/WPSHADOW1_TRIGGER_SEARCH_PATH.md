# WP-SHADOW1: fast `search_path` på INVOKER-triggerfunksjoner (sikkerhetsherding)

**Status (2026-12-03): BYGGET OG TESTET MOT EKTE (EMBEDDED) POSTGRES 16 - IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`.** Migrasjon **290**. Ingen flagg, ingen ny tabell, ingen datainnhold endres. Funn fra MC5a review A (I1) og MC2 delta-review A (D1).
Statusord: LUKKET HER / DEFERRED / NOT VERIFIED.

## 1. Hva som var galt

Postgres søker skjemaet `pg_temp` FØRST for relasjoner (tabeller, visninger), og retten til å lage midlertidige tabeller (`TEMP` på databasen) er et PUBLIC-privilegium. En trigger- eller vaktfunksjon som kjører med innkallerens rettigheter (SECURITY INVOKER) og leser eller skriver en tabell uten skjemakvalifisering slår derfor tabellnavnet opp via sesjonens `search_path`. En innkaller som kan kjøre SQL i sin egen sesjon (en kompromittert eller feilbrukt runtime-rolle) kan skygge tabellen med en temp-tabell, og vakten leser eller skriver i en tabell KALLEREN eier.

Påvist mot ekte Postgres i `wpshadow1-trigger-search-path` (seksjon B, mot funksjoner uten lås):
- `jarvis_devices_kind_guard` skriver revisjonsraden `device.kind_changed` i en skygget `audit_events`: enhetstypen endres, og den ekte revisjonen mangler.
- `evolution_ledger_before_insert` leser kjedehodet fra en skygget `evolution_change_ledger`: en rad lagres med forfalsket `seq`/`prev_hash` og `evolution_ledger_verify()` melder brutt kjede.
- Samme mønster gjelder alle triggerfunksjoner som slår opp en annen tabell (`incident_*`, `marketing_command_executed_guard`, `jarvis_org_lifecycle_*`): bevis (revisjon, overgang, journalrad) kan skygges.
Ingen av dem er SECURITY DEFINER, så skyggen virker bare i innkallerens egen sesjon, men det er nettopp den sesjonen vaktene skal binde. SECURITY DEFINER-funksjonene har allerede fast `search_path` (migrasjon 064 og egne definisjoner); MC2 sine to INSERT-vakter og vision-triggerne har det i sin egen definisjon.

## 2. Hva som er gjort (LUKKET HER)

`290_trigger_function_search_path.sql`: en regel, ikke en liste. En `DO`-løkke setter `SET search_path = pg_catalog, public, pg_temp` på hver plpgsql-triggerfunksjon i `public` som er SECURITY INVOKER, ikke eies av en utvidelse og ikke allerede har nøyaktig denne låsen (34 funksjoner på main; MC5a sin revisjonstrigger kommer i tillegg når den lander, og tas av samme regel fordi 290 kjører etter 172/173). `pg_catalog` først (systemfunksjoner og -operatorer kan ikke overstyres), `pg_temp` SIST (temp-objekter søkes aldri før de ekte), kun `public` imellom (alle appens tabeller ligger der, så atferden er uendret). Løkka er idempotent og dekker også triggerfunksjoner som senere migrasjoner med LAVERE nummer legger til; etter løkka stopper migrasjonen hvis noe gjenstår (`shadow1_trigger_functions_still_unpinned`). I tillegg låses `evolution_ledger_verify()` (kan kalles av runtime, leser hash-kjeden).

Framtidssikring: katalogtesten `wpshadow1-trigger-search-path` kjører over den ferdig migrerte databasen og feller (a) enhver triggerfunksjon eller SECURITY DEFINER-funksjon uten lås med `pg_catalog` først og `pg_temp` sist, og (b) enhver annen ulåst funksjon som ikke står på den eksplisitte, begrunnede listen. En funksjon som senere erstattes med `CREATE OR REPLACE FUNCTION` uten `SET search_path` mister låsen: testen feller det. Lister som er utdaterte (funksjonen er borte, er blitt låst, eller er blitt trigger/DEFINER) feller også testen.

## 3. Bevisst utenfor (ærlig)

| Funksjon | Hvorfor ikke låst |
|---|---|
| `cosine_sim` | ren matematikk på to arrays, ingen relasjoner; kalles per rad i likhetssøk (funksjonsnivå-SET koster per kall) |
| `ledger_at_text`, `ledger_entry_hash` | rene SQL-funksjoner (IMMUTABLE), ingen relasjoner |
| `jarvis_scope_fk`, `jarvis_scope_fk_named`, `jarvis_scope_fk_preflight`, `jarvis_knowledge_space_preflight` | migrasjonshjelpere (`REVOKE ALL ... FROM PUBLIC`): kjøres kun av admin under migrering |

- **DEFERRED: `REVOKE TEMP ON DATABASE <db> FROM PUBLIC`.** Ville fjernet hele angrepsklassen på rettighetsnivå (også for funksjoner og app-SQL som ikke er triggere), men krever at man vet hvilke roller og verktøy som bruker temp-tabeller (`ops/memory/invalidate-subjects.sql` gjør det, som admin) og at migreringsrollen eier databasen. Kjent som valgfri i MC2-runbooken §11. Foreslått som egen, liten pakke etter at eieren har bekreftet rollene på NAS-en.
- Låsen forhindrer skygging av TABELLER og TYPER. `pg_temp` søkes aldri implisitt for funksjoner og operatorer, så de var aldri en vei (skjønt `pg_catalog` først hindrer også at en funksjon i `public` overstyrer en systemfunksjon).
- En funksjon med `SET`-klausul kan ikke inlines og setter GUC-en per kall: en liten kostnad per rad på tabeller som skrives ofte (`events`, `audit_events`, `tool_executions`). Ikke lasttestet (NOT VERIFIED).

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

Rollback: ingen nødvendig (atferden er uendret). Skulle en funksjon vise seg å trenge en annen lås: `ALTER FUNCTION <navn>() RESET search_path;` per funksjon, men da feller katalogtesten, så en bevisst unntaksoppføring (med grunn) må inn i `UNPINNED_ALLOWED` i `wpshadow1-trigger-search-path.test.ts`.

## 5. Tester og mutanter

`modules/core/test/wpshadow1-trigger-search-path.test.ts` (mot ekte embedded Postgres): A katalogvakten (positiv/negativ kontroll av selve sjekken, den migrerte databasen, utdatert liste, idempotens), B angrepet er ekte mot en ulåst funksjon (simulert med `RESET search_path`) og lukket av migrasjonen, C lovlige baner uendret, D løkka er en generell regel (ny ulåst, feil-låst og feil-rekkefølge triggerfunksjon låses; en SECURITY DEFINER-funksjon røres ikke). Mutantene står i sluttrapporten (driver/katalog utenfor repoet).

## 6. Hva som IKKE er gjort

Ingen endring av funksjonskropper (ingen skjemakvalifisering av SQL i funksjonene: låsen er enklere å vakte og gjelder også fremtidige endringer av kroppen). Ingen endring av appens egen SQL. Ingen lasttest. Ikke kjørt mot NAS-ens Postgres (rolle-/eierforhold, `TEMP`-privilegiet i produksjon).
