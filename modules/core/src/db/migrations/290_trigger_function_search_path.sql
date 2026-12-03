-- WP-SHADOW1 (sikkerhetsherding; funn fra MC5a review A I1 og MC2 delta-review A D1): fast `search_path` på INVOKER-triggerfunksjoner.
--
-- Problemet: en trigger-/vaktfunksjon som kjører med innkallerens rettigheter (SECURITY INVOKER) og leser eller skriver en tabell UTEN skjemakvalifisering,
-- slår opp tabellnavnet via sesjonens `search_path`. Postgres søker `pg_temp` FØRST for relasjoner, og retten til å lage midlertidige tabeller (TEMP) er et
-- PUBLIC-privilegium. En innkaller som kan kjøre SQL i sin egen sesjon (en kompromittert eller feilbrukt runtime-rolle) kan derfor skygge tabellen vakten
-- slår opp (`CREATE TEMP TABLE audit_events (...)`) og få vakten til å lese eller skrive i en TABELL KALLEREN EIER: revisjonsraden havner i en temp-tabell
-- (og forsvinner), og hash-kjeden, «påkrevd overgang», «påkrevd bevis» og «påkrevd journalrad» leses fra en forfalsket tabell. Ingen av vaktene er
-- SECURITY DEFINER, så dette gjelder bare innkallerens egen sesjon, men det er nettopp den sesjonen vaktene skal binde.
-- (MC2 og vision-migrasjonene har allerede fast `search_path`; MC2 delta-review A viste angrepet og at fiksen er `SET search_path` på funksjonen.)
--
-- Tiltaket: ALLE plpgsql-triggerfunksjoner i `public` uten kanonisk lås får `SET search_path = pg_catalog, public, pg_temp` (pg_temp SIST: temp-objekter
-- søkes aldri først; `pg_catalog` først: systemfunksjoner og -operatorer kan ikke overstyres). Samme lås på `evolution_ledger_verify()` (kan kalles av runtime,
-- leser hash-kjeden). Løkka gjør én regel, ikke en håndskrevet liste: den dekker også triggerfunksjoner som senere migrasjoner med lavere nummer legger til
-- (rekkefølge på en FRISK database), og den er idempotent (en funksjon som allerede har kanonisk lås røres ikke). Feiler en ALTER (for eksempel manglende eierskap),
-- feiler hele migrasjonen og rulles tilbake (fail closed).
--
-- REKKEFØLGE PÅ EN EKSISTERENDE DATABASE: migratoren anvender ventende filer i navnerekkefølge, så en migrasjon med LAVERE nummer enn 290 som anvendes SENERE enn 290
-- (en senere WP) kjøres IKKE av løkka, og en `CREATE OR REPLACE FUNCTION` uten `SET search_path` mister låsen. Derfor må hver NY trigger-/SECURITY DEFINER-funksjon bære
-- `SET search_path = pg_catalog, public, pg_temp` i sin egen definisjon: vakt E i `wpshadow1-trigger-search-path` spiller av alle migrasjonene med en event-trigger og feller
-- enhver ulåst opprettelse utenom en lukket liste over de eldre; vakt A feller en ulåst funksjon i den ferdig migrerte katalogen.
--
-- Bevisst utenfor: rene hjelpefunksjoner uten relasjonstilgang (`cosine_sim`, `ledger_*`) og admin-hjelperne for migrering (`jarvis_scope_fk*`,
-- `jarvis_knowledge_space_preflight`, REVOKE ALL FROM PUBLIC): ingen runtime-vei, ingen relasjoner å skygge (eksplisitt liste i katalogtesten).
-- Ikke gjort her (DEFERRED, dokumentert i runbook): `REVOKE TEMP ON DATABASE ... FROM PUBLIC` (fjerner angrepsklassen på rettighetsnivå; krever å vite hvilke
-- roller og verktøy som bruker temp-tabeller; ops/memory/invalidate-subjects.sql bruker dem som admin).
-- Forover-only: ingen DROP, ingen datainnhold endres; atferd uendret (alle tabeller ligger i `public`).

DO $shadow1$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS sig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prokind = 'f'
       AND p.prosecdef = false
       AND p.prorettype = 'pg_catalog.trigger'::regtype
       AND p.prolang = (SELECT l.oid FROM pg_language l WHERE l.lanname = 'plpgsql')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
       AND NOT (coalesce(p.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog, public, pg_temp'])
     ORDER BY p.proname, p.oid
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', r.sig);
  END LOOP;
END
$shadow1$;

ALTER FUNCTION evolution_ledger_verify() SET search_path = pg_catalog, public, pg_temp;
