-- =====================================================================================================================================================
-- WP-MC8b DA6: isolasjonsbevis ETTER restore (HF3 MC-8 del b).
--
-- Kjøres av `restore-verify.mjs` (via `post-restore-isolation.mjs`) mot den GJENOPPRETTEDE scratch-databasen, som superuser:
--     psql -X -q -A -t -v ON_ERROR_STOP=1 -f - <database>
-- Kan også kjøres for hånd (da uten manifest-klasser: ORG_OWNED = alle tabeller i `public` med kolonnen `tenant_id`).
--
-- Hele skriptet ligger i EN transaksjon som ALLTID rulles tilbake: det skriver ingenting til databasen (kun temp-tabeller som forsvinner), og det eneste
-- som havner på stdout er EN linje `JARVIS_RESTORE_ISOLATION_REPORT {json}`. Rapporten har kun navn og antall - aldri radinnhold og aldri tenant-id-er.
--
-- Innstillinger (settes av kalleren med `SET jarvis_restore.<navn> = '...'` FØR skriptet; alle valgfrie):
--     runtime_role      appens gruppe-rolle (default jarvis_app); runtime-rollene = denne + alle medlemmer (rekursivt)
--     org_owned, user_owned, platform, global   kommaseparerte tabellnavn fra MC8a-manifestet (`schema-classes.baseline.json`)
--     trusted_roles     roller en `true`-policy kan være rettet mot uten brudd, og roller hvis SECURITY DEFINER-funksjoner utenfor baselinen flagges selv uten superuser/BYPASSRLS (default jarvis_definer; samme som MC8a
--                       `trustedPolicyRoles`). Preamblen setter den ALLTID selv: en omgivelsesinnstilling (`ALTER DATABASE .. SET`) i den gjenopprettede databasen skal aldri kunne endre dommen.
--     parent_allowlist  roller runtime-rollen har lov til å være medlem av (default ingen; MC8a `runtime_parent_allowlist`)
--     append_only_evidence  append-only bevistabeller unntatt `tenant_fk_missing` så lenge ingen runtime-rolle har UPDATE (heller ikke per kolonne), DELETE eller TRUNCATE på dem (MC8a `appendOnlyEvidenceTables`; default ingen)
--
-- Regelnavnene er MC8a-lintens (modules/core/src/testing/schema-classes/rules.ts) der regelen finnes der, med samme `table`/`detail`-format, slik at manifestets
-- baseline-unntak (`exceptions`) kan brukes uendret av kalleren. Eneste regel som ikke finnes i MC8a-linten: `cross_tenant_read` (ATFERD, ikke struktur).
--
-- To lag, bevisst: (1) STRUKTUR - katalogen er slik MC8a krever (RLS tvunget, policyer, roller, rettigheter); (2) ATFERD - som runtime-rollen (`SET LOCAL ROLE`) med
-- ekte tenant-kontekster, en tenant som ikke finnes og en tom kontekst ser den ALDRI en rad merket med en annen tenant (alle sju minne-romNAVN åpnet, slik at kun tenant-
-- porten er igjen). Atferdslaget er ikke tomt: rapporten teller radene som faktisk ble skjult og radene runtime-rollen faktisk så.
--
-- Avgrensning (ærlig): skrive-isolasjon (WITH CHECK) bevises kun strukturelt (`policy_with_check_missing`/`policy_scope`); USER_OWNED-tabeller bevises kun atferdsmessig
-- via medlemskapsformen mot `person_tenants`; `tenant_index_missing` er ikke en isolasjonsegenskap (kun ytelse) og sjekkes ikke her.
-- =====================================================================================================================================================
BEGIN;
SET LOCAL search_path TO pg_catalog, pg_temp;

-- ---- 0. HENDELSESTRIGGERE (fiksrunde 1, F4): FØR noe temp-objekt lages eller noe leses. Settet er ubetrodd (samme tillitsgrense som selve gjenopprettingen som superbruker): en hendelsestrigger i den
-- gjenopprettede databasen kjører ved hver DDL-setning under og kunne svelget funnene (`CREATE RULE .. DO INSTEAD NOTHING` på temp-tabellen). Alt som ikke står på den pinnede baselinen
-- (`jarvis_restore.event_trigger_baseline`, i dag TOM) avbryter skriptet RØDT med egen stage (`event_trigger`): ingen delrapport som kan tolkes som grønn. DO-blokker utløser ikke hendelsestriggere.
DO $iso$
DECLARE
  v_names text;
BEGIN
  SELECT string_agg(e.evtname::text, ',' ORDER BY e.evtname) INTO v_names
  FROM pg_event_trigger e
  WHERE e.evtname::text <> ALL (coalesce(string_to_array(nullif(current_setting('jarvis_restore.event_trigger_baseline', true), ''), ','), ARRAY[]::text[]));
  IF v_names IS NOT NULL THEN
    RAISE EXCEPTION 'JARVIS_RESTORE_ISOLATION_ABORT:event_trigger: hendelsestrigger(e) i den gjenopprettede databasen som ikke står på baselinen: %', v_names;
  END IF;
END
$iso$;

CREATE TEMP TABLE iso_v (rule text NOT NULL, tbl text, detail text NOT NULL) ON COMMIT DROP;
CREATE TEMP TABLE iso_cfg ON COMMIT DROP AS
SELECT coalesce(nullif(current_setting('jarvis_restore.runtime_role', true), ''), 'jarvis_app') AS runtime_role,
       (SELECT r.oid FROM pg_roles r WHERE r.rolname = coalesce(nullif(current_setting('jarvis_restore.runtime_role', true), ''), 'jarvis_app')) AS rt_oid,
       coalesce(string_to_array(nullif(current_setting('jarvis_restore.trusted_roles', true), ''), ','), ARRAY['jarvis_definer']) AS trusted,
       coalesce(string_to_array(nullif(current_setting('jarvis_restore.parent_allowlist', true), ''), ','), ARRAY[]::text[]) AS parent_ok,
       nullif(current_setting('jarvis_restore.org_owned', true), '') IS NOT NULL AS classified;

-- ---- klasser: fra manifestet, ellers oppdaget (ORG_OWNED = public-tabell med tenant_id) ---------------------------------------------------------------------
CREATE TEMP TABLE iso_class (tbl text PRIMARY KEY, cls text NOT NULL) ON COMMIT DROP;
INSERT INTO iso_class SELECT x, 'ORG_OWNED' FROM unnest(string_to_array(nullif(current_setting('jarvis_restore.org_owned', true), ''), ',')) x ON CONFLICT DO NOTHING;
INSERT INTO iso_class SELECT x, 'USER_OWNED' FROM unnest(string_to_array(nullif(current_setting('jarvis_restore.user_owned', true), ''), ',')) x ON CONFLICT DO NOTHING;
INSERT INTO iso_class SELECT x, 'PLATFORM' FROM unnest(string_to_array(nullif(current_setting('jarvis_restore.platform', true), ''), ',')) x ON CONFLICT DO NOTHING;
INSERT INTO iso_class SELECT x, 'GLOBAL' FROM unnest(string_to_array(nullif(current_setting('jarvis_restore.global', true), ''), ',')) x ON CONFLICT DO NOTHING;
INSERT INTO iso_class
SELECT c.relname, 'ORG_OWNED'
FROM pg_class c
WHERE NOT (SELECT classified FROM iso_cfg) AND c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
  AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped);

-- tabellene som faktisk finnes i den gjenopprettede databasen (en eldre sikkerhetskopi mangler tabeller nyere migrasjoner lager - det er ikke et isolasjonsbrudd)
CREATE TEMP TABLE iso_tbl ON COMMIT DROP AS
SELECT k.tbl, k.cls, c.oid, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, c.relowner AS owner_oid, pg_get_userbyid(c.relowner) AS owner
FROM iso_class k JOIN pg_class c ON c.relname = k.tbl AND c.relnamespace = 'public'::regnamespace AND c.relkind = 'r';

-- ---- 1. runtime-rollen: finnes, er trygg, og det gjør medlemmene og foreldrene ------------------------------------------------------------------------------
CREATE TEMP TABLE iso_roles ON COMMIT DROP AS
WITH RECURSIVE m(oid) AS (
  SELECT r.oid FROM pg_roles r WHERE r.oid = (SELECT rt_oid FROM iso_cfg)
  UNION
  SELECT am.member FROM pg_auth_members am JOIN m ON am.roleid = m.oid WHERE am.inherit_option OR am.set_option
)
SELECT r.oid, r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.oid = (SELECT rt_oid FROM iso_cfg) AS is_runtime
FROM m JOIN pg_roles r ON r.oid = m.oid;

CREATE TEMP TABLE iso_parents ON COMMIT DROP AS
WITH RECURSIVE up(oid) AS (
  SELECT am.roleid FROM pg_auth_members am WHERE am.member IN (SELECT oid FROM iso_roles)
  UNION
  SELECT am.roleid FROM pg_auth_members am JOIN up ON am.member = up.oid
)
SELECT r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole, r.rolreplication
FROM up JOIN pg_roles r ON r.oid = up.oid WHERE up.oid NOT IN (SELECT oid FROM iso_roles);

INSERT INTO iso_v SELECT 'runtime_role_unsafe', NULL, runtime_role || ':missing' FROM iso_cfg WHERE rt_oid IS NULL;
INSERT INTO iso_v
SELECT 'runtime_role_unsafe', NULL, r.rolname || ':' || concat_ws(',', CASE WHEN r.rolsuper THEN 'SUPERUSER' END, CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END,
       CASE WHEN r.rolcreatedb THEN 'CREATEDB' END, CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END, CASE WHEN r.rolreplication THEN 'REPLICATION' END)
FROM iso_roles r WHERE r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication;
INSERT INTO iso_v
SELECT 'runtime_role_unsafe', NULL, 'parent:' || p.rolname || ':' || concat_ws(',', CASE WHEN p.rolsuper THEN 'SUPERUSER' END, CASE WHEN p.rolbypassrls THEN 'BYPASSRLS' END,
       CASE WHEN p.rolcreatedb THEN 'CREATEDB' END, CASE WHEN p.rolcreaterole THEN 'CREATEROLE' END, CASE WHEN p.rolreplication THEN 'REPLICATION' END)
FROM iso_parents p WHERE p.rolsuper OR p.rolbypassrls OR p.rolcreatedb OR p.rolcreaterole OR p.rolreplication;
INSERT INTO iso_v SELECT 'runtime_parent_not_allowlisted', NULL, p.rolname FROM iso_parents p WHERE NOT EXISTS (SELECT 1 FROM iso_cfg c WHERE p.rolname::text = ANY (c.parent_ok));
INSERT INTO iso_v SELECT 'runtime_create_in_public', NULL, r.rolname FROM iso_roles r WHERE NOT r.rolsuper AND has_schema_privilege(r.oid, 'public', 'CREATE');
INSERT INTO iso_v SELECT 'runtime_create_in_database', NULL, r.rolname FROM iso_roles r WHERE NOT r.rolsuper AND has_database_privilege(r.oid, current_database(), 'CREATE');

-- innloggingsroller med BYPASSRLS/superuser UTENFOR runtime-gruppen (fiksrunde 1, F5): de er ikke i `iso_roles` (kun runtime-rollen og medlemmene), så ingen av reglene over ser dem.
-- Fiksrunde 2 (F6 b): også en innloggingsrolle som er MEDLEM (direkte eller via en mellomrolle, med eller uten arv) av en slik rolle, selv en NOLOGIN-rolle: medlemmet kan bytte til den. Detaljen
-- navngir de privilegerte foreldrene (`MEMBER_OF=a+b`), og står etter egne attributter (`navn:BYPASSRLS,MEMBER_OF=a`). En superuser regnes av `pg_has_role` som medlem av ALLE roller, så foreldrene
-- navngis ikke for en superuser (den er allerede maksimalt privilegert; detaljen forblir `navn:SUPERUSER`).
-- Unntak: oppstartsbrukeren (oid 10) og en eksplisitt pinnet baseline (`jarvis_restore.privileged_login_baseline`, i dag tom). NOLOGIN-roller er ikke et funn selv (kan ikke koble til).
INSERT INTO iso_v
SELECT 'privileged_login_role', NULL,
       r.rolname || ':' || concat_ws(',', CASE WHEN r.rolsuper THEN 'SUPERUSER' END, CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END,
         CASE WHEN NOT r.rolsuper THEN (SELECT 'MEMBER_OF=' || string_agg(p.rolname::text, '+' ORDER BY p.rolname) FROM pg_roles p WHERE (p.rolsuper OR p.rolbypassrls) AND p.oid <> r.oid AND pg_has_role(r.oid, p.oid, 'MEMBER')) END)
FROM pg_roles r
WHERE r.rolcanlogin AND r.oid <> 10::oid AND r.oid NOT IN (SELECT oid FROM iso_roles)
  AND (r.rolsuper OR r.rolbypassrls OR EXISTS (SELECT 1 FROM pg_roles p WHERE (p.rolsuper OR p.rolbypassrls) AND p.oid <> r.oid AND pg_has_role(r.oid, p.oid, 'MEMBER')))
  AND r.rolname::text <> ALL (coalesce(string_to_array(nullif(current_setting('jarvis_restore.privileged_login_baseline', true), ''), ','), ARRAY[]::text[]));

-- ---- 2. relasjoner MC8a ikke har en modell for (visning/partisjon/fremmed tabell/annet skjema); tabeller manifestet ikke kjenner ----------------------------------
INSERT INTO iso_v
SELECT 'unmanaged_relation', c.relname, n.nspname || '.' || c.relname || ':' || c.relkind::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
  AND (n.nspname <> 'public' OR c.relkind <> 'r' OR c.relispartition)
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e');
INSERT INTO iso_v
SELECT 'unclassified_table', c.relname, ''
FROM pg_class c
WHERE (SELECT classified FROM iso_cfg) AND c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND NOT c.relispartition AND NOT EXISTS (SELECT 1 FROM iso_class k WHERE k.tbl = c.relname);

-- ---- 3. tabellnivå (alle klasser): eier, farlige rettigheter ------------------------------------------------------------------------------------------------
INSERT INTO iso_v
SELECT 'owner_is_runtime', t.tbl, t.owner
FROM iso_tbl t WHERE EXISTS (SELECT 1 FROM iso_roles r WHERE NOT r.rolsuper AND pg_has_role(r.oid, t.owner_oid, 'MEMBER'));
INSERT INTO iso_v
SELECT 'app_dangerous_privilege', t.tbl, d.list
FROM iso_tbl t
CROSS JOIN LATERAL (
  SELECT concat_ws(',',
    CASE WHEN bool_or(has_table_privilege(r.oid, t.oid, 'TRUNCATE')) THEN 'TRUNCATE' END,
    CASE WHEN bool_or(has_table_privilege(r.oid, t.oid, 'TRIGGER')) THEN 'TRIGGER' END,
    CASE WHEN bool_or(has_any_column_privilege(r.oid, t.oid, 'REFERENCES')) THEN 'REFERENCES' END) AS list
  FROM iso_roles r WHERE NOT r.rolsuper) d
WHERE d.list <> '';
INSERT INTO iso_v
SELECT 'platform_app_access', t.tbl, d.list
FROM iso_tbl t
CROSS JOIN LATERAL (
  SELECT concat_ws(',',
    CASE WHEN bool_or(has_any_column_privilege(r.oid, t.oid, 'SELECT')) THEN 'SELECT' END,
    CASE WHEN bool_or(has_any_column_privilege(r.oid, t.oid, 'INSERT')) THEN 'INSERT' END,
    CASE WHEN bool_or(has_any_column_privilege(r.oid, t.oid, 'UPDATE')) THEN 'UPDATE' END,
    CASE WHEN bool_or(has_table_privilege(r.oid, t.oid, 'DELETE')) THEN 'DELETE' END) AS list
  FROM iso_roles r WHERE NOT r.rolsuper) d
WHERE t.cls = 'PLATFORM' AND d.list <> '';
INSERT INTO iso_v
SELECT 'global_app_write', t.tbl, d.list
FROM iso_tbl t
CROSS JOIN LATERAL (
  SELECT concat_ws(',',
    CASE WHEN bool_or(has_any_column_privilege(r.oid, t.oid, 'INSERT')) THEN 'INSERT' END,
    CASE WHEN bool_or(has_any_column_privilege(r.oid, t.oid, 'UPDATE')) THEN 'UPDATE' END,
    CASE WHEN bool_or(has_table_privilege(r.oid, t.oid, 'DELETE')) THEN 'DELETE' END) AS list
  FROM iso_roles r WHERE NOT r.rolsuper) d
WHERE t.cls = 'GLOBAL' AND d.list <> '';

-- ---- 3b. SECURITY DEFINER-funksjoner (fiksrunde 1, F3) ------------------------------------------------------------------------------------------------------
-- En DEFINER-funksjon kjører med EIERENS rettigheter: eies den av en superuser/BYPASSRLS-rolle (direkte eller via medlemskap, også uten arv) og kan runtime-rollen (eller PUBLIC) kjøre den, omgår den RLS
-- for appen. MC8a-linten har `definer_*`-reglene i katalog-lint, men den kjøres ikke mot en gjenopprettet database. Her: slik funksjon = `definer_function`, MED MINDRE den står på baselinen
-- (`jarvis_restore.definer_allowlist` = MC8a `definer_allowlist` i schema-classes.baseline.json: SAMME liste, `;`-skilt, `navn(type,type)`, kun i `public`). En baseline-funksjon må fortsatt ha låst
-- search_path (pg_catalog først, pg_temp sist) - ellers `definer_search_path`. Bare navn/signatur/eier rapporteres, aldri funksjonskroppen.
-- Fiksrunde 2 (F6 a): en funksjon utenfor baselinen som eies av en BETRODD rolle (`jarvis_restore.trusted_roles`, default jarvis_definer, eller et medlem av den) flagges også: den rollen har bevisst lesetilgang og
-- trygge `true`-policyer (som `policy_true` unntar), så en NY funksjon der kan gi runtime-rollen den tilgangen uten at noen annen regel ser det. En eier uten privilegier og uten tillit er fortsatt ikke et funn.
-- Utvidelses-eide funksjoner er IKKE unntatt (ingen `pg_depend`-unntak her).
CREATE TEMP TABLE iso_def ON COMMIT DROP AS
SELECT p.oid, n.nspname::text AS sch, p.proname::text AS name, replace(oidvectortypes(p.proargtypes), ', ', ',') AS args, o.rolname::text AS owner,
       (o.rolsuper OR o.rolbypassrls OR EXISTS (SELECT 1 FROM pg_roles pr WHERE (pr.rolsuper OR pr.rolbypassrls) AND pr.oid <> o.oid AND pg_has_role(o.oid, pr.oid, 'MEMBER'))) AS privileged,
       (o.rolname::text = ANY (cfg.trusted) OR EXISTS (SELECT 1 FROM pg_roles tr WHERE tr.rolname::text = ANY (cfg.trusted) AND tr.oid <> o.oid AND pg_has_role(o.oid, tr.oid, 'MEMBER'))) AS trusted_owner,
       EXISTS (SELECT 1 FROM iso_roles r WHERE NOT r.rolsuper AND has_function_privilege(r.oid, p.oid, 'EXECUTE')) AS rt_exec,
       (SELECT substr(c, length('search_path=') + 1) FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%' LIMIT 1) AS sp
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles o ON o.oid = p.proowner CROSS JOIN iso_cfg cfg
WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%';
CREATE TEMP TABLE iso_def_ok ON COMMIT DROP AS
SELECT x AS sig FROM unnest(string_to_array(nullif(current_setting('jarvis_restore.definer_allowlist', true), ''), ';')) x;
INSERT INTO iso_v
SELECT 'definer_function', NULL, d.sch || '.' || d.name || '(' || d.args || '):' || d.owner
FROM iso_def d
WHERE (d.privileged OR d.trusted_owner) AND d.rt_exec AND NOT (d.sch = 'public' AND EXISTS (SELECT 1 FROM iso_def_ok k WHERE k.sig = d.name || '(' || d.args || ')'));
INSERT INTO iso_v
SELECT 'definer_search_path', NULL, d.sch || '.' || d.name || '(' || d.args || '):' || coalesce(d.sp, 'ingen')
FROM iso_def d
WHERE d.sch = 'public' AND EXISTS (SELECT 1 FROM iso_def_ok k WHERE k.sig = d.name || '(' || d.args || ')')
  AND NOT (coalesce((string_to_array(replace(d.sp, ' ', ''), ','))[1], '') = 'pg_catalog'
       AND coalesce((string_to_array(replace(d.sp, ' ', ''), ','))[cardinality(string_to_array(replace(d.sp, ' ', ''), ','))], '') = 'pg_temp');

-- ---- 4. RLS og policyer (ORG_OWNED/USER_OWNED) --------------------------------------------------------------------------------------------------------------
INSERT INTO iso_v
SELECT 'rls_not_forced', t.tbl, (CASE WHEN t.rls THEN 'enabled' ELSE 'disabled' END) || ',' || (CASE WHEN t.forced THEN 'forced' ELSE 'not-forced' END)
FROM iso_tbl t WHERE t.cls IN ('ORG_OWNED', 'USER_OWNED') AND NOT (t.rls AND t.forced);

CREATE TEMP TABLE iso_pol ON COMMIT DROP AS
SELECT t.tbl, t.cls, p.polname AS name, p.polcmd AS cmd, p.polpermissive AS permissive,
       (p.polroles = '{0}'::oid[] OR EXISTS (SELECT 1 FROM unnest(p.polroles) pr WHERE pr <> 0 AND c.rt_oid IS NOT NULL AND pg_has_role(c.rt_oid, pr, 'MEMBER'))) AS applies,
       (NOT (0 = ANY (p.polroles)) AND NOT EXISTS (SELECT 1 FROM unnest(p.polroles) pr WHERE pr <> 0 AND pg_get_userbyid(pr)::text <> ALL (c.trusted))) AS trusted_only,
       regexp_replace(pg_get_expr(p.polqual, p.polrelid), '\s+', ' ', 'g') AS qual,
       regexp_replace(pg_get_expr(p.polwithcheck, p.polrelid), '\s+', ' ', 'g') AS chk
FROM pg_policy p JOIN iso_tbl t ON t.oid = p.polrelid CROSS JOIN iso_cfg c;

INSERT INTO iso_v SELECT 'policy_true', tbl, name || ':using' FROM iso_pol WHERE NOT trusted_only AND qual = 'true';
INSERT INTO iso_v SELECT 'policy_true', tbl, name || ':check' FROM iso_pol WHERE NOT trusted_only AND chk = 'true';
INSERT INTO iso_v
SELECT 'policy_coverage_missing', t.tbl, concat_ws(',',
  CASE WHEN NOT EXISTS (SELECT 1 FROM iso_pol p WHERE p.tbl = t.tbl AND p.applies AND p.permissive AND p.cmd IN ('*', 'r')) THEN 'SELECT' END,
  CASE WHEN NOT EXISTS (SELECT 1 FROM iso_pol p WHERE p.tbl = t.tbl AND p.applies AND p.permissive AND p.cmd IN ('*', 'a')) THEN 'INSERT' END,
  CASE WHEN NOT EXISTS (SELECT 1 FROM iso_pol p WHERE p.tbl = t.tbl AND p.applies AND p.permissive AND p.cmd IN ('*', 'w')) THEN 'UPDATE' END,
  CASE WHEN NOT EXISTS (SELECT 1 FROM iso_pol p WHERE p.tbl = t.tbl AND p.applies AND p.permissive AND p.cmd IN ('*', 'd')) THEN 'DELETE' END)
FROM iso_tbl t
WHERE t.cls IN ('ORG_OWNED', 'USER_OWNED')
  AND (NOT EXISTS (SELECT 1 FROM iso_pol p WHERE p.tbl = t.tbl AND p.applies AND p.permissive AND p.cmd IN ('*', 'r'))
    OR NOT EXISTS (SELECT 1 FROM iso_pol p WHERE p.tbl = t.tbl AND p.applies AND p.permissive AND p.cmd IN ('*', 'a'))
    OR NOT EXISTS (SELECT 1 FROM iso_pol p WHERE p.tbl = t.tbl AND p.applies AND p.permissive AND p.cmd IN ('*', 'w'))
    OR NOT EXISTS (SELECT 1 FROM iso_pol p WHERE p.tbl = t.tbl AND p.applies AND p.permissive AND p.cmd IN ('*', 'd')));

-- tenant-avgrensningen er STRENGT `tenant_id = current_setting('jarvis.tenant_id', ...)`, evt. som første ledd i en AND (en OR/true-variant stemmer ikke med noen av de to formene)
CREATE TEMP TABLE iso_scope ON COMMIT DROP AS
SELECT x.canon FROM (VALUES ('(tenant_id = current_setting(''jarvis.tenant_id''::text, true))'), ('(tenant_id = current_setting(''jarvis.tenant_id''::text))')) x (canon);
INSERT INTO iso_v
SELECT 'policy_scope', p.tbl, p.name || ':using'
FROM iso_pol p
WHERE p.cls = 'ORG_OWNED' AND p.applies AND p.permissive AND p.cmd <> 'a'
  AND NOT EXISTS (SELECT 1 FROM iso_scope s WHERE p.qual = s.canon OR starts_with(p.qual, '(' || s.canon || ' AND '));
INSERT INTO iso_v
SELECT 'policy_scope', p.tbl, p.name || ':check'
FROM iso_pol p
WHERE p.cls = 'ORG_OWNED' AND p.applies AND p.permissive AND p.cmd IN ('*', 'a', 'w') AND p.chk IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM iso_scope s WHERE p.chk = s.canon OR starts_with(p.chk, '(' || s.canon || ' AND '));
INSERT INTO iso_v SELECT 'policy_with_check_missing', p.tbl, p.name FROM iso_pol p WHERE p.cls = 'ORG_OWNED' AND p.applies AND p.permissive AND p.cmd IN ('*', 'a', 'w') AND p.chk IS NULL;

-- ---- 5. ORG_OWNED: tenant_id finnes, er NOT NULL og er forankret i `tenants` (direkte FK, eller sammensatt FK mot en annen ORG_OWNED-tabell) -------------------
INSERT INTO iso_v SELECT 'org_no_tenant_id', t.tbl, '' FROM iso_tbl t
WHERE t.cls = 'ORG_OWNED' AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped);
INSERT INTO iso_v SELECT 'tenant_id_nullable', t.tbl, '' FROM iso_tbl t JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
WHERE t.cls = 'ORG_OWNED' AND NOT a.attnotnull;
INSERT INTO iso_v
SELECT 'tenant_fk_missing', t.tbl, ''
FROM iso_tbl t JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
WHERE t.cls = 'ORG_OWNED' AND t.tbl <> 'tenants'
  AND NOT (t.tbl = ANY (coalesce(string_to_array(nullif(current_setting('jarvis_restore.append_only_evidence', true), ''), ','), ARRAY[]::text[]))
    AND NOT EXISTS (SELECT 1 FROM iso_roles r WHERE NOT r.rolsuper AND (has_any_column_privilege(r.oid, t.oid, 'UPDATE') OR has_table_privilege(r.oid, t.oid, 'DELETE') OR has_table_privilege(r.oid, t.oid, 'TRUNCATE'))))
  AND NOT EXISTS (
    SELECT 1 FROM pg_constraint k
    WHERE k.conrelid = t.oid AND k.contype = 'f' AND a.attnum = ANY (k.conkey)
      AND (k.confrelid = to_regclass('public.tenants') OR (cardinality(k.conkey) > 1 AND EXISTS (SELECT 1 FROM iso_tbl r WHERE r.oid = k.confrelid AND r.cls = 'ORG_OWNED'))));

-- ---- 5b. revisjonskjedens vern (WP-MC13b, migrasjon 180): er migrasjon 180 anvendt (står i schema_migrations), eller finnes kjeden, skal vernetriggerne finnes og være på (append-only-vernet også under replica,
-- altså ENABLE ALWAYS): en droppet kjedetabell skjuler ikke vernet. schema_migrations leses kun når den er en vanlig tabell (en visning kunne kjørt kode som superbruker). ------------------------------------------
CREATE TEMP TABLE iso_chain (expected boolean NOT NULL) ON COMMIT DROP;
DO $iso$
DECLARE
  v_applied boolean := false;
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL AND (SELECT c.relkind FROM pg_class c WHERE c.oid = to_regclass('public.schema_migrations')) IN ('r', 'p') THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.schema_migrations WHERE name = ''180_audit_chain.sql'')' INTO v_applied;
  END IF;
  INSERT INTO iso_chain VALUES (v_applied OR to_regclass('public.audit_event_chain') IS NOT NULL);
END
$iso$;
INSERT INTO iso_v
SELECT 'audit_guard_missing', x.tbl, x.name || CASE WHEN t.oid IS NULL THEN ':missing' ELSE ':weakened' END
FROM (VALUES
  ('audit_events', 'audit_events_append_only', true), ('audit_events', 'audit_events_no_truncate', true), ('audit_events', 'audit_events_chain_trg', false), ('audit_events', 'audit_events_chain_note_trg', false),
  ('audit_event_chain', 'audit_event_chain_stamp_trg', false), ('audit_event_chain', 'audit_event_chain_no_update_delete', true), ('audit_event_chain', 'audit_event_chain_no_truncate', true),
  ('audit_checkpoints', 'audit_checkpoints_guard_trg', false), ('audit_checkpoints', 'audit_checkpoints_no_update_delete', true), ('audit_checkpoints', 'audit_checkpoints_no_truncate', true),
  ('audit_chain_genesis', 'audit_chain_genesis_no_update_delete', true), ('audit_chain_genesis', 'audit_chain_genesis_no_truncate', true)
) AS x(tbl, name, always)
LEFT JOIN pg_trigger t ON t.tgrelid = to_regclass(format('public.%I', x.tbl)) AND t.tgname = x.name AND NOT t.tgisinternal
WHERE (SELECT expected FROM iso_chain)
  AND (t.oid IS NULL OR t.tgenabled::text <> ALL (CASE WHEN x.always THEN ARRAY['A'] ELSE ARRAY['O', 'A'] END));

-- ---- 6. ATFERD: som runtime-rollen, med ekte tenant-kontekster, en tenant som ikke finnes og en tom kontekst -------------------------------------------------
CREATE TEMP TABLE iso_counts (k text PRIMARY KEY, v bigint NOT NULL) ON COMMIT DROP;
DO $iso$
DECLARE
  v_real    text[] := ARRAY[]::text[];
  -- ALLE sju romNAVN (`MemorySpace` i @jarvis/contracts = CHECK-en på rom-kolonnen i hver tabell). Rom-policyene sammenligner rom-KOLONNEN (`space`/`memory_space_id`, som bærer navnet) med denne
  -- listen; `memory_spaces.memory_space_id` er en uavhengig id og er IKKE navnet (en liste av id-er åpnet ingenting og gjorde atferdsbeviset blindt for alle minne-lignende tabeller).
  -- Listen er skrevet inn her; flyt 2 (`mc8b-restore-flow.test.ts`) feller hvis den avviker fra `MemorySpaceSchema`.
  v_spaces  text   := 'business,guest,health,home,personal,project,shared';
  v_labels  text[];
  v_tids    text[];
  v_tbls    text[];
  v_utbls   text[];
  v_total   bigint[] := ARRAY[]::bigint[];
  v_c1      bigint[] := ARRAY[]::bigint[];
  v_c2      bigint[] := ARRAY[]::bigint[];
  v_role    text;
  v_rolenames text[];
  v_n       bigint;
  v_c1n     bigint;
  v_c2n     bigint;
  v_vis     bigint;
  v_foreign bigint;
  v_leaks   text;
  v_beh     jsonb  := '[]'::jsonb;
  v_hidden  bigint := 0;
  v_own     bigint := 0;
  v_rows    bigint := 0;
  v_unread  bigint := 0;
  v_unr     boolean := false;
  v_probes  bigint := 0;
  v_roles   bigint := 0;
  i int;
  k int;
BEGIN
  -- ALLE relasjoner som leses her leses som superuser: kun r/p (tabell/partisjonert tabell). En visning/materialisert visning/fremmed tabell kunne kjørt hostil kode som superuser
  -- (B sin probe v3: `public.tenants` som visning over en funksjon); den flagges av `unmanaged_relation` og leses ALDRI (fiksrunde 1, F4).
  IF to_regclass('public.tenants') IS NOT NULL AND (SELECT c.relkind FROM pg_class c WHERE c.oid = to_regclass('public.tenants')) IN ('r', 'p') THEN
    EXECUTE 'SELECT coalesce(array_agg(tenant_id ORDER BY tenant_id), ARRAY[]::text[]) FROM (SELECT tenant_id FROM public.tenants ORDER BY tenant_id LIMIT 2) s' INTO v_real;
  END IF;
  v_labels := ARRAY[]::text[];
  v_tids := ARRAY[]::text[];
  FOR i IN 1..coalesce(array_length(v_real, 1), 0) LOOP
    v_labels := v_labels || ('real_' || i);
    v_tids := v_tids || v_real[i];
  END LOOP;
  v_labels := v_labels || ARRAY['unknown_tenant', 'empty_context'];
  v_tids := v_tids || ARRAY['__restore_probe_no_such_tenant__', ''];

  SELECT coalesce(array_agg(tbl ORDER BY tbl), ARRAY[]::text[]) INTO v_tbls FROM iso_tbl t
   WHERE t.cls = 'ORG_OWNED' AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped);
  SELECT coalesce(array_agg(tbl ORDER BY tbl), ARRAY[]::text[]) INTO v_utbls FROM iso_tbl t
   WHERE t.cls = 'USER_OWNED' AND to_regclass('public.person_tenants') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attname = 'person_id' AND a.attnum > 0 AND NOT a.attisdropped);

  -- fasit som superuser (RLS omgås): antall rader per tabell totalt og per ekte tenant. Uten dette kunne «0 synlige» like gjerne bety «tomme tabeller».
  FOR i IN 1..coalesce(array_length(v_tbls, 1), 0) LOOP
    -- samme krav per tabell (iso_tbl har allerede kun relkind r; dette er et ekstra, selvstendig belte før superuser-lesingen)
    IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', v_tbls[i])) AND c.relkind IN ('r', 'p')) THEN
      v_total := v_total || 0::bigint;
      v_c1 := v_c1 || 0::bigint;
      v_c2 := v_c2 || 0::bigint;
      CONTINUE;
    END IF;
    EXECUTE format('SELECT count(*), count(*) FILTER (WHERE tenant_id = $1), count(*) FILTER (WHERE tenant_id = $2) FROM public.%I', v_tbls[i]) INTO v_n, v_c1n, v_c2n USING v_real[1], v_real[2];
    v_total := v_total || v_n;
    v_c1 := v_c1 || v_c1n;
    v_c2 := v_c2 || v_c2n;
    v_rows := v_rows + v_n;
  END LOOP;

  -- rollene leses INN i en tabell her (en åpen markør mot temp-tabellen kunne ellers møte `SET LOCAL ROLE` under løkken)
  SELECT coalesce(array_agg(rolname ORDER BY is_runtime DESC, rolname), ARRAY[]::text[]) INTO v_rolenames FROM iso_roles WHERE NOT rolsuper;
  FOREACH v_role IN ARRAY v_rolenames LOOP
    v_roles := v_roles + 1;
    EXECUTE format('SET LOCAL ROLE %I', v_role);
    PERFORM set_config('jarvis.memory_spaces', v_spaces, true);
    FOR i IN 1..coalesce(array_length(v_tbls, 1), 0) LOOP
      v_leaks := '';
      v_unr := false;
      FOR k IN 1..array_length(v_labels, 1) LOOP
        PERFORM set_config('jarvis.tenant_id', v_tids[k], true);
        BEGIN
          EXECUTE format('SELECT count(*), count(*) FILTER (WHERE tenant_id IS DISTINCT FROM $1) FROM public.%I', v_tbls[i]) INTO v_vis, v_foreign USING v_tids[k];
        EXCEPTION WHEN insufficient_privilege THEN
          v_unread := v_unread + 1;
          v_unr := true;
          CONTINUE;
        END;
        v_probes := v_probes + 1;
        IF k <= coalesce(array_length(v_real, 1), 0) THEN
          v_own := v_own + (v_vis - v_foreign);
          v_hidden := v_hidden + (v_total[i] - CASE WHEN k = 1 THEN v_c1[i] ELSE v_c2[i] END) - v_foreign;
        END IF;
        IF v_foreign > 0 THEN v_leaks := v_leaks || v_labels[k] || '=' || v_foreign || ' '; END IF;
      END LOOP;
      IF v_leaks <> '' THEN
        v_beh := v_beh || jsonb_build_array(jsonb_build_object('rule', 'cross_tenant_read', 'table', v_tbls[i], 'detail', v_role || ':' || trim(v_leaks)));
      END IF;
      -- en probe som ikke kunne kjøres er IKKE et bevis for isolasjon (fiksrunde 1, F6, reviewer B S03): den gir et eget funn i stedet for å telle stille
      IF v_unr THEN
        v_beh := v_beh || jsonb_build_array(jsonb_build_object('rule', 'probe_unreadable', 'table', v_tbls[i], 'detail', v_role));
      END IF;
    END LOOP;
    FOR i IN 1..coalesce(array_length(v_utbls, 1), 0) LOOP
      v_leaks := '';
      v_unr := false;
      FOR k IN 1..array_length(v_labels, 1) LOOP
        PERFORM set_config('jarvis.tenant_id', v_tids[k], true);
        BEGIN
          EXECUTE format('SELECT count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM public.person_tenants pt WHERE pt.person_id = u.person_id AND pt.tenant_id = $1)) FROM public.%I u', v_utbls[i]) INTO v_foreign USING v_tids[k];
        EXCEPTION WHEN insufficient_privilege THEN
          v_unread := v_unread + 1;
          v_unr := true;
          CONTINUE;
        END;
        v_probes := v_probes + 1;
        IF v_foreign > 0 THEN v_leaks := v_leaks || v_labels[k] || '=' || v_foreign || ' '; END IF;
      END LOOP;
      IF v_leaks <> '' THEN
        v_beh := v_beh || jsonb_build_array(jsonb_build_object('rule', 'cross_tenant_read', 'table', v_utbls[i], 'detail', v_role || ':' || trim(v_leaks)));
      END IF;
      IF v_unr THEN
        v_beh := v_beh || jsonb_build_array(jsonb_build_object('rule', 'probe_unreadable', 'table', v_utbls[i], 'detail', v_role));
      END IF;
    END LOOP;
    RESET ROLE;
  END LOOP;
  RESET ROLE;

  INSERT INTO iso_v SELECT x ->> 'rule', x ->> 'table', x ->> 'detail' FROM jsonb_array_elements(v_beh) x;
  INSERT INTO iso_counts VALUES
    ('org_tables_probed', coalesce(array_length(v_tbls, 1), 0)), ('user_tables_probed', coalesce(array_length(v_utbls, 1), 0)),
    ('contexts', coalesce(array_length(v_labels, 1), 0)), ('real_tenants_used', coalesce(array_length(v_real, 1), 0)), ('roles_probed', v_roles),
    ('probes', v_probes), ('unreadable_probes', v_unread),
    ('rows_in_probed_tables', v_rows), ('foreign_rows_hidden', v_hidden), ('own_rows_visible', v_own);
END
$iso$;

-- ---- skriveprøve (fiksrunde 1, F6): «skriptet skriver ingenting» er en KJØRT påstand, ikke en tekst ---------------------------------------------------------------
-- En ekte tabell i `public` skrives og leses INNE i transaksjonen (rapporten teller den: `rollback_canary` = 1), og finnes ikke etterpå fordi transaksjonen rulles tilbake. Flyt 2 sjekker begge deler.
CREATE TABLE public.jarvis_iso_rollback_canary (x int);
INSERT INTO public.jarvis_iso_rollback_canary VALUES (1);
INSERT INTO iso_counts SELECT 'rollback_canary', count(*) FROM public.jarvis_iso_rollback_canary;

-- ---- rapport ------------------------------------------------------------------------------------------------------------------------------------------------
SELECT 'JARVIS_RESTORE_ISOLATION_REPORT ' || jsonb_build_object(
  'version', 1,
  'runtime_role', (SELECT runtime_role FROM iso_cfg),
  'classes', CASE WHEN (SELECT classified FROM iso_cfg) THEN 'manifest' ELSE 'discovered' END,
  'roles_checked', (SELECT coalesce(jsonb_agg(rolname ORDER BY rolname), '[]'::jsonb) FROM iso_roles),
  'tables_present', (SELECT count(*) FROM iso_tbl),
  'violations_total', (SELECT count(*) FROM iso_v),
  -- antall per regel (ALLE funn), og de første 60 funnene per regel: en flom av én regel (f.eks. eier = runtime på alle tabeller) skal aldri skjule en annen regel
  'by_rule', (SELECT coalesce(jsonb_object_agg(rule, n), '{}'::jsonb) FROM (SELECT rule, count(*) AS n FROM iso_v GROUP BY rule) s),
  'violations', (SELECT coalesce(jsonb_agg(jsonb_build_object('rule', rule, 'table', tbl, 'detail', detail) ORDER BY rule, tbl, detail), '[]'::jsonb)
                 FROM (SELECT rule, tbl, detail, row_number() OVER (PARTITION BY rule ORDER BY tbl, detail) AS rn FROM iso_v) s WHERE rn <= 60),
  'counts', (SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb) FROM iso_counts)
)::text;
ROLLBACK;
