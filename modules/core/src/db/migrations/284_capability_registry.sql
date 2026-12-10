-- WP-EV18 (HF2 EV-18 del a, HF6 D-CI-19, D-497): REGISTER FOR LÆRTE EVNER (skills) med livssyklus DISCOVERED -> SANDBOX -> VERIFIED -> APPROVED -> ACTIVE -> DEPRECATED. DORMANT: ingen kode i apps/* kobler registeret, og tabellene er tomme
-- til noe gjør det. Forover-only og append-only (ingen DROP/RENAME/DELETE); ingen flagg.
--
-- MODELL (ingen kopi av sannhet): en SKILL er en stabil identitet; en VERSJON er uforanderlig (kanonisk spesifikasjon som tekst, `spec_hash` = SHA-256 over teksten, regnet på nytt av databasen); tilstanden er PR (skill, versjon) og er SIDEN
-- AV DEN SISTE OVERGANGEN i `capability_registry_transitions` (ingen tilstandskolonne og ingen visning: MC8a `unmanaged_relation`). En skill REFERERER verktøy `(tool_id, action)` i verktøyregisteret; klassetabellen kopieres aldri.
--
-- TENANT-EID (ORG_OWNED, ikke GLOBAL som 075): hver tabell har `tenant_id`, RLS FORCE og en policy med WITH CHECK, og HASH-KJEDEN er PER TENANT. MC8a-regelen `global_app_write` nekter skrivende runtime-rolle på en ny GLOBAL-tabell, og registeret er per tenant
-- (hvert selskap/tenant har sitt eget sett skills og sin egen aktiveringshistorikk). `jarvis_app` har kun SELECT + INSERT: UPDATE/DELETE/TRUNCATE avvises av triggere for alle (også en administrator som ikke først deaktiverer dem).
--
-- INTEGRITET I DATABASEN SELV (backstop; kodevakten i modulen er primær, databasen er siste skanse):
--   * KANT-, AKTØR- OG KLASSEREGELEN i `capability_registry_edge_rule` (speilet i TypeScript `assessEdge`; uttømmende paritetstest): kun lovlige kanter, `learning_projection` kan aldri lagres, `system_seed` kun ingen -> ACTIVE for en
--     `grandfathered` skill (én gang per skill), ACTIVE kun av `owner` (godkjenning kreves) eller `release_pipeline` (kun E1, canary), E3 er frosset (kun avvikling av eier).
--   * BEVISKRAV per kant (`evidence`-kind, sandkasse uten produksjonscredential, eval-resultat mot versjonens suite med lik digest og `pass`, canary `pass`) og `approval_ref NOT NULL` for APPROVED og eierens ACTIVE; ingen godkjenning ellers.
--   * ENGANGSBRUK: `UNIQUE (tenant_id, approval_ref)` (der den finnes). Idempotens: `UNIQUE (tenant_id, idempotency_key)`.
--   * MAKS ÉN ACTIVE VERSJON per skill (ny aktivering må avvikle forrige FØRST i samme transaksjon).
--   * `seq`, `prev_hash`, `spec_hash`, `at` og `entry_hash` settes av BEFORE INSERT-triggeren under en advisory-lås PER TENANT: kallere kan ikke velge rekkefølge, tid eller hash, og to samtidige innsettinger gir en entydig kjede.
--     `entry_hash` = SHA-256 over (prev_hash, tenant, seq, ...felt, at) PLUSS tilstanden i skill- og versjonsraden på overgangstidspunktet (skill-slug, origin og opprettelsestid; versjonens opprettelsestid, risiko- og aktiveringsklasse og
--     eval-suite-feltene), med US (0x1f) som feltskille: aktiveringsklassen avgjør om eieren må signere, så en stille endring av den (eller av origin, slug, tid og suite) bryter hashen til ALLE overgangene til versjonen.
--     Formelen er speilet i TypeScript `capabilityChainHash` (paritetstest). Skill- og versjonsradene er uforanderlige, så verdiene er stabile; ingen data fantes da dette ble lagt inn, så ingen omkjeding var nødvendig.
--   * `capability_registry_verify(tenant)` regner kjeden på nytt over de LAGREDE skill- og versjonsradene (også at overgangens `spec_hash` stemmer med versjonen, og at versjonens tekst stemmer med hashen) og returnerer første ødelagte
--     `seq` (NULL = hel kjede). En overgang uten skill- eller versjonsrad er et brudd.
-- AVGRENSNING (NOT VERIFIED): hash-kjeden beviser at historikken ikke er endret UNDER hodet, men en databaseadministrator som deaktiverer triggerne kan skrive om hele kjeden (også med nye hasher), og et kuttet HALE (siste rader slettet) er en gyldig,
-- kortere kjede uten et eksternt sjekkpunkt (HF3 MC13b/D-MC-31 er neste slice). Konsumenter (`transitionsSince`) kan oppdage tilbakerulling ved å holde forrige hode. Databasen kan IKKE verifisere godkjenningens signatur (det gjør
-- aktiveringsautoriteten i koden): en skriver med fri SQL kan sette inn en påstått `approval_ref`; tillitsnivået er det samme som for `audit_events` (skrivbar for skrivende rolle, append-only mot endring og sletting). Backstoppen er også svakere enn
-- kodevakten på noen punkter: den kontrollerer ikke at `owner` har `user:`-ref og andre `service:`-ref, ikke at en ny versjon er høyere enn de forrige, ikke at spesifikasjonen er en gyldig skill (kun gyldig JSON-objekt), og forseglingen av baselinen
-- (`origin = grandfathered` kun fra seeding) og «E3 kun seedet» er håndhevet i TypeScript. `review_requests` er ikke kjedet.
--
-- WP-SHADOW1: HVER funksjon under bærer `SET search_path = pg_catalog, public, pg_temp` selv (migrasjon 290 kjører ikke på nytt på en eksisterende database), og tabellene leses fullt kvalifisert (en TEMP-tabell kan ikke skygge dem).
-- Rollback: forover-only. Eldre kode ignorerer tabellene; ingenting leser dem uten registeret, som ikke er koblet til noen kjøretid.

-- jarvis-class: capability_registry_skills ORG_OWNED
CREATE TABLE capability_registry_skills (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  ev_capability_id text NOT NULL,
  slug             text NOT NULL,
  origin           text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ev_capability_id),
  CONSTRAINT capability_registry_skills_slug_key UNIQUE (tenant_id, slug),
  CONSTRAINT capability_registry_skills_id_ck CHECK (ev_capability_id ~ '^cap_[0-9a-f]{24}$'),
  CONSTRAINT capability_registry_skills_slug_ck CHECK (slug ~ '^[a-z][a-z0-9]*([._-][a-z0-9]+)*$' AND char_length(slug) <= 120),
  CONSTRAINT capability_registry_skills_origin_ck CHECK (origin IN ('grandfathered', 'discovered', 'manual'))
);

-- jarvis-class: capability_registry_versions ORG_OWNED
CREATE TABLE capability_registry_versions (
  tenant_id         text NOT NULL REFERENCES tenants (tenant_id),
  ev_capability_id  text NOT NULL,
  version           text NOT NULL,
  -- Kanonisk JSON-tekst (sorterte nøkler, sorterte og dedupliserte lister): nøyaktig det som er hashet. Ingen fritekst: alle felt har låste formater (modulens `SkillSpecSchema`).
  spec              text NOT NULL,
  spec_hash         text NOT NULL,
  -- Utledet av katalogen ved registrering (maks av utledet og påstått). E3 finnes kun for en seedet `grandfathered` versjon (frosset authority-verktøy).
  activation_class  text NOT NULL,
  risk_class        text NOT NULL,
  -- Speiler `eval_suite_ref` i spesifikasjonen (trigger sjekker likheten); begge eller ingen. Påkrevd for å nå VERIFIED.
  eval_suite_id     text,
  eval_suite_digest text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ev_capability_id, version),
  CONSTRAINT capability_registry_versions_skill_fk FOREIGN KEY (tenant_id, ev_capability_id) REFERENCES capability_registry_skills (tenant_id, ev_capability_id),
  CONSTRAINT capability_registry_versions_version_ck CHECK (version ~ '^(0|[1-9][0-9]{0,5})[.](0|[1-9][0-9]{0,5})[.](0|[1-9][0-9]{0,5})$'),
  CONSTRAINT capability_registry_versions_spec_ck CHECK (octet_length(spec) <= 32768),
  CONSTRAINT capability_registry_versions_spec_hash_ck CHECK (spec_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT capability_registry_versions_activation_class_ck CHECK (activation_class IN ('E1', 'E2', 'E3')),
  CONSTRAINT capability_registry_versions_risk_class_ck CHECK (risk_class IN ('A', 'B', 'C', 'D')),
  CONSTRAINT capability_registry_versions_eval_suite_id_ck CHECK (eval_suite_id IS NULL OR eval_suite_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  CONSTRAINT capability_registry_versions_eval_suite_digest_ck CHECK (eval_suite_digest IS NULL OR eval_suite_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT capability_registry_versions_eval_pair_ck CHECK ((eval_suite_id IS NULL) = (eval_suite_digest IS NULL))
);

-- jarvis-class: capability_registry_transitions ORG_OWNED
CREATE TABLE capability_registry_transitions (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  -- Settes av triggeren (kallere kan ikke velge): strengt økende per tenant uten hull.
  seq              bigint NOT NULL,
  ev_capability_id text NOT NULL,
  version          text NOT NULL,
  from_state       text,
  to_state         text NOT NULL,
  -- `learning_projection` (HF6) kan aldri lagres: læring kan aldri gjøre en overgang (kun `requestReview`).
  actor_kind       text NOT NULL,
  -- Pseudonym (`user:<id>` for en person, `service:<id>` for en tjeneste); aldri et navn.
  actor_ref        text NOT NULL,
  source           text NOT NULL,
  task_id          text,
  session_id       text,
  -- Kopieres fra versjonen av triggeren (kallere kan ikke påstå en annen hash).
  spec_hash        text NOT NULL,
  approval_ref     text,
  idempotency_key  text NOT NULL,
  -- Kanonisk JSON (kun refs, enum, hash og tidsstempel): beviset for kanten.
  evidence         text NOT NULL,
  at               timestamptz NOT NULL DEFAULT clock_timestamp(),
  prev_hash        text NOT NULL,
  entry_hash       text NOT NULL,
  PRIMARY KEY (tenant_id, seq),
  CONSTRAINT capability_registry_transitions_version_fk FOREIGN KEY (tenant_id, ev_capability_id, version) REFERENCES capability_registry_versions (tenant_id, ev_capability_id, version),
  CONSTRAINT capability_registry_transitions_entry_hash_key UNIQUE (tenant_id, entry_hash),
  CONSTRAINT capability_registry_transitions_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT capability_registry_transitions_seq_ck CHECK (seq >= 1),
  -- Samme format som skill- og versjonsraden (A-I2): hash-teksten skiller feltene med US (0x1f), og injektiviteten skal ikke hvile på fremmednøkkelen alene (en administrator som deaktiverer triggerne deaktiverer også FK-ene).
  CONSTRAINT capability_registry_transitions_id_ck CHECK (ev_capability_id ~ '^cap_[0-9a-f]{24}$'),
  CONSTRAINT capability_registry_transitions_version_ck CHECK (version ~ '^(0|[1-9][0-9]{0,5})[.](0|[1-9][0-9]{0,5})[.](0|[1-9][0-9]{0,5})$'),
  CONSTRAINT capability_registry_transitions_from_ck CHECK (from_state IS NULL OR from_state IN ('DISCOVERED', 'SANDBOX', 'VERIFIED', 'APPROVED', 'ACTIVE', 'DEPRECATED')),
  CONSTRAINT capability_registry_transitions_to_ck CHECK (to_state IN ('DISCOVERED', 'SANDBOX', 'VERIFIED', 'APPROVED', 'ACTIVE', 'DEPRECATED')),
  CONSTRAINT capability_registry_transitions_actor_kind_ck CHECK (actor_kind IN ('discovery', 'evolution_pipeline', 'release_pipeline', 'owner', 'system_seed')),
  CONSTRAINT capability_registry_transitions_actor_ref_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9._-]{1,128}$'),
  CONSTRAINT capability_registry_transitions_source_ck CHECK (source ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT capability_registry_transitions_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  CONSTRAINT capability_registry_transitions_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  CONSTRAINT capability_registry_transitions_spec_hash_ck CHECK (spec_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT capability_registry_transitions_approval_ck CHECK (approval_ref IS NULL OR approval_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  CONSTRAINT capability_registry_transitions_idem_ck CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  CONSTRAINT capability_registry_transitions_evidence_ck CHECK (char_length(evidence) <= 4096 AND evidence::jsonb IS NOT NULL),
  CONSTRAINT capability_registry_transitions_hash_ck CHECK (prev_hash ~ '^[0-9a-f]{64}$' AND entry_hash ~ '^[0-9a-f]{64}$')
);
-- Enkeltbruk også i databasen: samme godkjenning kan aldri brukes to ganger i en tenant.
CREATE UNIQUE INDEX capability_registry_transitions_approval_once ON capability_registry_transitions (tenant_id, approval_ref) WHERE approval_ref IS NOT NULL;
-- Tilstandsoppslag (siste overgang per versjon) og strømmen per skill.
CREATE INDEX capability_registry_transitions_version_idx ON capability_registry_transitions (tenant_id, ev_capability_id, version, seq);

-- jarvis-class: capability_registry_review_requests ORG_OWNED
CREATE TABLE capability_registry_review_requests (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  request_id       text NOT NULL,
  ev_capability_id text NOT NULL,
  version          text,
  requested_by_kind text NOT NULL,
  requested_by_ref text NOT NULL,
  -- Lukket ordforråd (aldri fritekst); forespørselen endrer ALDRI en tilstand.
  reason_code      text NOT NULL,
  evidence_ref     text,
  source           text NOT NULL,
  task_id          text,
  session_id       text,
  idempotency_key  text NOT NULL,
  at               timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, request_id),
  CONSTRAINT capability_registry_review_requests_skill_fk FOREIGN KEY (tenant_id, ev_capability_id) REFERENCES capability_registry_skills (tenant_id, ev_capability_id),
  CONSTRAINT capability_registry_review_requests_version_fk FOREIGN KEY (tenant_id, ev_capability_id, version) REFERENCES capability_registry_versions (tenant_id, ev_capability_id, version),
  CONSTRAINT capability_registry_review_requests_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT capability_registry_review_requests_id_ck CHECK (request_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT capability_registry_review_requests_kind_ck CHECK (requested_by_kind IN ('discovery', 'evolution_pipeline', 'release_pipeline', 'owner', 'learning_projection')),
  CONSTRAINT capability_registry_review_requests_ref_ck CHECK (requested_by_ref ~ '^(user|service):[A-Za-z0-9._-]{1,128}$'),
  CONSTRAINT capability_registry_review_requests_reason_ck CHECK (reason_code IN
    ('validated_evidence', 'degraded_evidence', 'recalled_evidence', 'drift_detected', 'tool_missing', 'class_changed', 'promotion_candidate', 'owner_attention')),
  CONSTRAINT capability_registry_review_requests_evidence_ck CHECK (evidence_ref IS NULL OR evidence_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  CONSTRAINT capability_registry_review_requests_source_ck CHECK (source ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT capability_registry_review_requests_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  CONSTRAINT capability_registry_review_requests_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  CONSTRAINT capability_registry_review_requests_idem_ck CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$')
);
CREATE INDEX capability_registry_review_requests_skill_idx ON capability_registry_review_requests (tenant_id, ev_capability_id, at);

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Hjelpefunksjoner (alle med fast search_path; ingen SECURITY DEFINER: alt kjører med innkallerens rettigheter og RLS)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Tenant-låsen: serialiserer ALLE innsettinger i en tenants kjede (én hode), og tjenestelaget tar den FØR sine kontroller slik at sjekk og innsetting er atomiske. Samme nøkkel brukes av triggeren.
CREATE FUNCTION capability_registry_lock(p_tenant text) RETURNS void LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('jarvis_capability_registry:' || p_tenant, 0))
$$;

CREATE FUNCTION capability_registry_at_text(p_at timestamptz) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$$;

-- Hash-formelen (speilet i TypeScript `capabilityChainHash`): feltene i fast rekkefølge, skilt med US (0x1f); valgfrie felt som tom streng. De åtte siste feltene er tilstanden i skill- og versjonsraden (slug, origin, skillens opprettelsestid,
-- versjonens opprettelsestid, risiko- og aktiveringsklasse, eval-suite-id og -digest): de binder klassen som avgjør hvem som må signere til hver overgang.
CREATE FUNCTION capability_registry_entry_hash(
  p_prev text, p_tenant text, p_seq bigint, p_id text, p_version text, p_from text, p_to text, p_actor_kind text, p_actor_ref text, p_source text,
  p_task text, p_session text, p_spec_hash text, p_approval text, p_idem text, p_evidence text, p_at_text text,
  p_slug text, p_origin text, p_skill_created text, p_version_created text, p_risk text, p_activation text, p_suite_id text, p_suite_digest text
) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT encode(sha256(convert_to(
    concat_ws(E'\x1f', p_prev, p_tenant, p_seq::text, p_id, p_version, coalesce(p_from, ''), p_to, p_actor_kind, p_actor_ref, p_source,
              coalesce(p_task, ''), coalesce(p_session, ''), p_spec_hash, coalesce(p_approval, ''), p_idem, p_evidence, p_at_text,
              coalesce(p_slug, ''), coalesce(p_origin, ''), coalesce(p_skill_created, ''), coalesce(p_version_created, ''), coalesce(p_risk, ''), coalesce(p_activation, ''), coalesce(p_suite_id, ''), coalesce(p_suite_digest, '')),
    'UTF8')), 'hex')
$$;

-- KANT-, AKTØR- OG KLASSEREGELEN. Returnerer NULL når overgangen er lovlig, ellers en lukket årsak (samme ord som TypeScript `assessEdge`; uttømmende paritetstest). Rekkefølgen av årsaker er fast:
-- 1. fra DEPRECATED eller fra = til; 2. learning_projection; 3. ingen kant; 4. system_seed utenfor (ingen -> ACTIVE); 5. ingen regel for aktøren; 6. seed-regel uten grandfathered; 7. klassen er ikke tillatt (E3 frosset, ellers E2 krever eier).
CREATE FUNCTION capability_registry_edge_rule(p_from text, p_to text, p_actor text, p_class text, p_origin text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  WITH rules (from_state, to_state, actors, classes, seed_only) AS (VALUES
    ('', 'DISCOVERED', ARRAY['discovery', 'evolution_pipeline', 'owner'], ARRAY['E1', 'E2'], false),
    ('', 'ACTIVE', ARRAY['system_seed'], ARRAY['E1', 'E2', 'E3'], true),
    ('DISCOVERED', 'SANDBOX', ARRAY['discovery', 'evolution_pipeline', 'owner'], ARRAY['E1', 'E2'], false),
    ('SANDBOX', 'VERIFIED', ARRAY['release_pipeline', 'owner'], ARRAY['E1', 'E2'], false),
    ('VERIFIED', 'APPROVED', ARRAY['owner'], ARRAY['E1', 'E2'], false),
    ('APPROVED', 'ACTIVE', ARRAY['owner'], ARRAY['E1', 'E2'], false),
    ('APPROVED', 'ACTIVE', ARRAY['release_pipeline'], ARRAY['E1'], false),
    ('DISCOVERED', 'DEPRECATED', ARRAY['owner'], ARRAY['E1', 'E2'], false),
    ('DISCOVERED', 'DEPRECATED', ARRAY['release_pipeline'], ARRAY['E1', 'E2'], false),
    ('SANDBOX', 'DEPRECATED', ARRAY['owner'], ARRAY['E1', 'E2'], false),
    ('SANDBOX', 'DEPRECATED', ARRAY['release_pipeline'], ARRAY['E1', 'E2'], false),
    ('VERIFIED', 'DEPRECATED', ARRAY['owner'], ARRAY['E1', 'E2'], false),
    ('VERIFIED', 'DEPRECATED', ARRAY['release_pipeline'], ARRAY['E1', 'E2'], false),
    ('APPROVED', 'DEPRECATED', ARRAY['owner'], ARRAY['E1', 'E2'], false),
    ('APPROVED', 'DEPRECATED', ARRAY['release_pipeline'], ARRAY['E1', 'E2'], false),
    ('ACTIVE', 'DEPRECATED', ARRAY['owner'], ARRAY['E1', 'E2', 'E3'], false),
    ('ACTIVE', 'DEPRECATED', ARRAY['release_pipeline'], ARRAY['E1', 'E2'], false)
  ), edge AS (
    SELECT * FROM rules WHERE rules.from_state = coalesce(p_from, '') AND rules.to_state = p_to
  )
  SELECT CASE
    WHEN p_from = 'DEPRECATED' OR p_from IS NOT DISTINCT FROM p_to THEN 'edge_illegal'
    WHEN p_actor = 'learning_projection' THEN 'learning_cannot_transition'
    WHEN NOT EXISTS (SELECT 1 FROM edge) THEN 'edge_illegal'
    WHEN p_actor = 'system_seed' AND NOT (p_from IS NULL AND p_to = 'ACTIVE') THEN 'seed_not_allowed'
    WHEN NOT EXISTS (SELECT 1 FROM edge WHERE p_actor = ANY (edge.actors)) THEN 'actor_not_allowed'
    WHEN EXISTS (SELECT 1 FROM edge WHERE p_actor = ANY (edge.actors) AND edge.seed_only) AND p_origin IS DISTINCT FROM 'grandfathered' THEN 'seed_not_allowed'
    WHEN NOT EXISTS (SELECT 1 FROM edge WHERE p_actor = ANY (edge.actors) AND p_class = ANY (edge.classes)) THEN CASE WHEN p_class = 'E3' THEN 'e3_frozen' ELSE 'e2_requires_owner' END
    ELSE NULL
  END
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Triggere
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION capability_registry_forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP;
END;
$$;

CREATE TRIGGER capability_registry_skills_no_mutation BEFORE UPDATE OR DELETE ON capability_registry_skills FOR EACH ROW EXECUTE FUNCTION capability_registry_forbid_mutation();
CREATE TRIGGER capability_registry_skills_no_truncate BEFORE TRUNCATE ON capability_registry_skills FOR EACH STATEMENT EXECUTE FUNCTION capability_registry_forbid_mutation();
CREATE TRIGGER capability_registry_versions_no_mutation BEFORE UPDATE OR DELETE ON capability_registry_versions FOR EACH ROW EXECUTE FUNCTION capability_registry_forbid_mutation();
CREATE TRIGGER capability_registry_versions_no_truncate BEFORE TRUNCATE ON capability_registry_versions FOR EACH STATEMENT EXECUTE FUNCTION capability_registry_forbid_mutation();
CREATE TRIGGER capability_registry_transitions_no_mutation BEFORE UPDATE OR DELETE ON capability_registry_transitions FOR EACH ROW EXECUTE FUNCTION capability_registry_forbid_mutation();
CREATE TRIGGER capability_registry_transitions_no_truncate BEFORE TRUNCATE ON capability_registry_transitions FOR EACH STATEMENT EXECUTE FUNCTION capability_registry_forbid_mutation();
CREATE TRIGGER capability_registry_review_requests_no_mutation BEFORE UPDATE OR DELETE ON capability_registry_review_requests FOR EACH ROW EXECUTE FUNCTION capability_registry_forbid_mutation();
CREATE TRIGGER capability_registry_review_requests_no_truncate BEFORE TRUNCATE ON capability_registry_review_requests FOR EACH STATEMENT EXECUTE FUNCTION capability_registry_forbid_mutation();

-- Versjonsvakten: spesifikasjonen er gyldig JSON under taket, `spec_hash` er SHA-256 over den lagrede teksten (databasen hasher på nytt), eval-referansen i kolonnene er den samme som i spesifikasjonen, og E3 finnes kun for en seedet skill.
CREATE FUNCTION capability_registry_versions_before_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  skill_origin text;
  spec_json jsonb;
BEGIN
  SELECT s.origin INTO skill_origin FROM public.capability_registry_skills s WHERE s.tenant_id = NEW.tenant_id AND s.ev_capability_id = NEW.ev_capability_id;
  IF skill_origin IS NULL THEN
    RAISE EXCEPTION 'capability_registry:skill_unknown' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    spec_json := NEW.spec::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'capability_registry:spec_invalid' USING ERRCODE = 'check_violation';
  END;
  IF jsonb_typeof(spec_json) <> 'object' THEN
    RAISE EXCEPTION 'capability_registry:spec_invalid' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.spec_hash IS DISTINCT FROM encode(sha256(convert_to(NEW.spec, 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'capability_registry:spec_hash_mismatch' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.eval_suite_id IS DISTINCT FROM (spec_json #>> '{eval_suite_ref,suite_id}') OR NEW.eval_suite_digest IS DISTINCT FROM (spec_json #>> '{eval_suite_ref,digest}') THEN
    RAISE EXCEPTION 'capability_registry:spec_invalid' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.activation_class = 'E3' AND skill_origin <> 'grandfathered' THEN
    RAISE EXCEPTION 'capability_registry:e3_frozen' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER capability_registry_versions_guard BEFORE INSERT ON capability_registry_versions FOR EACH ROW EXECUTE FUNCTION capability_registry_versions_before_insert();

-- Overgangsvakten (backstop) og hash-kjeden. Kjører under tenantens advisory-lås; alt kallerens hash-/rekkefølgefelt overstyres.
CREATE FUNCTION capability_registry_transitions_before_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  last_seq bigint;
  last_hash text;
  skill_origin text;
  skill_slug text;
  skill_created text;
  version_spec_hash text;
  version_class text;
  version_risk text;
  version_created text;
  version_suite_id text;
  version_suite_digest text;
  current_state text;
  rule_reason text;
  ev jsonb;
  expected_kind text;
BEGIN
  PERFORM public.capability_registry_lock(NEW.tenant_id);

  SELECT s.origin, s.slug, public.capability_registry_at_text(s.created_at) INTO skill_origin, skill_slug, skill_created
    FROM public.capability_registry_skills s WHERE s.tenant_id = NEW.tenant_id AND s.ev_capability_id = NEW.ev_capability_id;
  SELECT v.spec_hash, v.activation_class, v.risk_class, public.capability_registry_at_text(v.created_at), v.eval_suite_id, v.eval_suite_digest
    INTO version_spec_hash, version_class, version_risk, version_created, version_suite_id, version_suite_digest
    FROM public.capability_registry_versions v WHERE v.tenant_id = NEW.tenant_id AND v.ev_capability_id = NEW.ev_capability_id AND v.version = NEW.version;
  IF skill_origin IS NULL OR version_spec_hash IS NULL THEN
    RAISE EXCEPTION 'capability_registry:version_unknown' USING ERRCODE = 'check_violation';
  END IF;

  SELECT t.to_state INTO current_state FROM public.capability_registry_transitions t
   WHERE t.tenant_id = NEW.tenant_id AND t.ev_capability_id = NEW.ev_capability_id AND t.version = NEW.version ORDER BY t.seq DESC LIMIT 1;
  IF NEW.from_state IS DISTINCT FROM current_state THEN
    RAISE EXCEPTION 'capability_registry:from_state_mismatch' USING ERRCODE = 'check_violation';
  END IF;

  rule_reason := public.capability_registry_edge_rule(current_state, NEW.to_state, NEW.actor_kind, version_class, skill_origin);
  IF rule_reason IS NOT NULL THEN
    RAISE EXCEPTION 'capability_registry:%', rule_reason USING ERRCODE = 'check_violation';
  END IF;
  -- Seed-overgangen skjer én gang per skill (ingen annen rad for skillen finnes).
  IF NEW.actor_kind = 'system_seed' AND EXISTS (SELECT 1 FROM public.capability_registry_transitions t WHERE t.tenant_id = NEW.tenant_id AND t.ev_capability_id = NEW.ev_capability_id) THEN
    RAISE EXCEPTION 'capability_registry:seed_not_allowed' USING ERRCODE = 'check_violation';
  END IF;

  -- Bevis: riktig type for kanten, og de tre innholdskravene (sandkasse uten produksjonscredential, eval-resultat med lik digest og pass, canary pass).
  BEGIN
    ev := NEW.evidence::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'capability_registry:evidence_invalid' USING ERRCODE = 'check_violation';
  END;
  IF jsonb_typeof(ev) <> 'object' THEN
    RAISE EXCEPTION 'capability_registry:evidence_invalid' USING ERRCODE = 'check_violation';
  END IF;
  expected_kind := CASE
    WHEN current_state IS NULL AND NEW.to_state = 'DISCOVERED' THEN 'registration'
    WHEN current_state IS NULL AND NEW.to_state = 'ACTIVE' THEN 'baseline'
    WHEN NEW.to_state = 'SANDBOX' THEN 'sandbox_run'
    WHEN NEW.to_state = 'VERIFIED' THEN 'eval_result'
    WHEN NEW.to_state = 'APPROVED' THEN 'owner_approval'
    WHEN NEW.to_state = 'ACTIVE' AND NEW.actor_kind = 'owner' THEN 'owner_approval'
    WHEN NEW.to_state = 'ACTIVE' THEN 'canary'
    WHEN NEW.to_state = 'DEPRECATED' THEN 'deprecation'
  END;
  IF ev ->> 'kind' IS DISTINCT FROM expected_kind THEN
    RAISE EXCEPTION 'capability_registry:evidence_kind_mismatch' USING ERRCODE = 'check_violation';
  END IF;
  IF expected_kind = 'sandbox_run' AND coalesce(ev ->> 'credential_scope', '') NOT IN ('none', 'sandbox') THEN
    RAISE EXCEPTION 'capability_registry:sandbox_credential_scope' USING ERRCODE = 'check_violation';
  END IF;
  IF expected_kind = 'eval_result' THEN
    IF version_suite_digest IS NULL THEN
      RAISE EXCEPTION 'capability_registry:eval_suite_required' USING ERRCODE = 'check_violation';
    END IF;
    IF ev ->> 'suite_id' IS DISTINCT FROM version_suite_id OR ev ->> 'suite_digest' IS DISTINCT FROM version_suite_digest THEN
      RAISE EXCEPTION 'capability_registry:eval_digest_mismatch' USING ERRCODE = 'check_violation';
    END IF;
    IF ev ->> 'result' IS DISTINCT FROM 'pass' THEN
      RAISE EXCEPTION 'capability_registry:eval_failed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF expected_kind = 'canary' AND ev ->> 'result' IS DISTINCT FROM 'pass' THEN
    RAISE EXCEPTION 'capability_registry:canary_failed' USING ERRCODE = 'check_violation';
  END IF;
  IF expected_kind = 'baseline' AND coalesce(ev ->> 'baseline_digest', '') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'capability_registry:evidence_invalid' USING ERRCODE = 'check_violation';
  END IF;

  -- Godkjenning: påkrevd (og bundet til beviset) for APPROVED og eierens ACTIVE; aldri ellers.
  IF expected_kind = 'owner_approval' THEN
    IF NEW.approval_ref IS NULL THEN
      RAISE EXCEPTION 'capability_registry:approval_missing' USING ERRCODE = 'check_violation';
    END IF;
    IF ev ->> 'approval_ref' IS DISTINCT FROM NEW.approval_ref THEN
      RAISE EXCEPTION 'capability_registry:approval_binding_mismatch' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.approval_ref IS NOT NULL THEN
    RAISE EXCEPTION 'capability_registry:approval_not_applicable' USING ERRCODE = 'check_violation';
  END IF;

  -- Maks én ACTIVE versjon per skill: en ny aktivering må avvikle forrige FØRST (i samme transaksjon).
  IF NEW.to_state = 'ACTIVE' AND EXISTS (
    SELECT 1 FROM (
      SELECT DISTINCT ON (t.version) t.version, t.to_state FROM public.capability_registry_transitions t
       WHERE t.tenant_id = NEW.tenant_id AND t.ev_capability_id = NEW.ev_capability_id ORDER BY t.version, t.seq DESC
    ) latest WHERE latest.to_state = 'ACTIVE' AND latest.version <> NEW.version
  ) THEN
    RAISE EXCEPTION 'capability_registry:second_active_version' USING ERRCODE = 'check_violation';
  END IF;

  SELECT t.seq, t.entry_hash INTO last_seq, last_hash FROM public.capability_registry_transitions t WHERE t.tenant_id = NEW.tenant_id ORDER BY t.seq DESC LIMIT 1;
  NEW.spec_hash := version_spec_hash;
  NEW.seq := coalesce(last_seq, 0) + 1;
  NEW.prev_hash := coalesce(last_hash, repeat('0', 64));
  NEW.at := clock_timestamp();
  NEW.entry_hash := public.capability_registry_entry_hash(
    NEW.prev_hash, NEW.tenant_id, NEW.seq, NEW.ev_capability_id, NEW.version, NEW.from_state, NEW.to_state, NEW.actor_kind, NEW.actor_ref, NEW.source,
    NEW.task_id, NEW.session_id, NEW.spec_hash, NEW.approval_ref, NEW.idempotency_key, NEW.evidence, public.capability_registry_at_text(NEW.at),
    skill_slug, skill_origin, skill_created, version_created, version_risk, version_class, version_suite_id, version_suite_digest);
  RETURN NEW;
END;
$$;

CREATE TRIGGER capability_registry_transitions_guard BEFORE INSERT ON capability_registry_transitions FOR EACH ROW EXECUTE FUNCTION capability_registry_transitions_before_insert();

-- Hver skill har minst én versjon, og hver versjon har en opprettelsesrad (første overgang): utsatte kontroller ved COMMIT (en delvis skrevet skill kan aldri committes).
CREATE FUNCTION capability_registry_skill_needs_version() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.capability_registry_versions v WHERE v.tenant_id = NEW.tenant_id AND v.ev_capability_id = NEW.ev_capability_id) THEN
    RAISE EXCEPTION 'capability_registry:database_constraint' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION capability_registry_version_needs_creation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.capability_registry_transitions t
     WHERE t.tenant_id = NEW.tenant_id AND t.ev_capability_id = NEW.ev_capability_id AND t.version = NEW.version AND t.from_state IS NULL
  ) THEN
    RAISE EXCEPTION 'capability_registry:database_constraint' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER capability_registry_skill_needs_version AFTER INSERT ON capability_registry_skills
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION capability_registry_skill_needs_version();
CREATE CONSTRAINT TRIGGER capability_registry_version_needs_creation AFTER INSERT ON capability_registry_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION capability_registry_version_needs_creation();

-- Regner en tenants kjede på nytt over de LAGREDE skill- og versjonsradene. Returnerer første `seq` der kjeden er ødelagt (hull, feil prev_hash, feil hash, en overgang uten versjon eller skill, en overgang hvis `spec_hash` ikke stemmer med
-- versjonen, en versjon hvis tekst ikke stemmer med hashen, eller en endret klasse/origin/slug/tid/suite i skill- eller versjonsraden: de er med i hashen), ellers NULL. Kjørt av en rolle under RLS må tenant-konteksten være tenanten som
-- verifiseres (ellers ville en tom, filtrert mengde gitt et vakuøst «intakt»).
CREATE FUNCTION capability_registry_verify(p_tenant text) RETURNS bigint LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r record;
  expected_prev text := repeat('0', 64);
  expected_seq bigint := 1;
BEGIN
  IF pg_catalog.row_security_active('public.capability_registry_transitions'::regclass) AND current_setting('jarvis.tenant_id', true) IS DISTINCT FROM p_tenant THEN
    RAISE EXCEPTION 'capability_registry:tenant_context_mismatch' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOR r IN
    SELECT t.*, public.capability_registry_at_text(t.at) AS at_text, v.spec AS version_spec, v.spec_hash AS version_spec_hash,
           s.slug AS skill_slug, s.origin AS skill_origin, public.capability_registry_at_text(s.created_at) AS skill_created,
           public.capability_registry_at_text(v.created_at) AS version_created, v.risk_class AS version_risk, v.activation_class AS version_class,
           v.eval_suite_id AS version_suite_id, v.eval_suite_digest AS version_suite_digest
      FROM public.capability_registry_transitions t
      LEFT JOIN public.capability_registry_versions v ON v.tenant_id = t.tenant_id AND v.ev_capability_id = t.ev_capability_id AND v.version = t.version
      LEFT JOIN public.capability_registry_skills s ON s.tenant_id = t.tenant_id AND s.ev_capability_id = t.ev_capability_id
     WHERE t.tenant_id = p_tenant ORDER BY t.seq
  LOOP
    IF r.seq <> expected_seq OR r.prev_hash <> expected_prev
       OR r.version_spec IS NULL OR r.skill_slug IS NULL OR r.spec_hash <> r.version_spec_hash OR r.version_spec_hash <> encode(sha256(convert_to(r.version_spec, 'UTF8')), 'hex')
       OR r.entry_hash <> public.capability_registry_entry_hash(
            r.prev_hash, r.tenant_id, r.seq, r.ev_capability_id, r.version, r.from_state, r.to_state, r.actor_kind, r.actor_ref, r.source,
            r.task_id, r.session_id, r.spec_hash, r.approval_ref, r.idempotency_key, r.evidence, r.at_text,
            r.skill_slug, r.skill_origin, r.skill_created, r.version_created, r.version_risk, r.version_class, r.version_suite_id, r.version_suite_digest) THEN
      RETURN r.seq;
    END IF;
    expected_prev := r.entry_hash;
    expected_seq := expected_seq + 1;
  END LOOP;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- RLS (FORCE: også tabelleieren) og rettigheter (kun SELECT + INSERT; aldri UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

ALTER TABLE capability_registry_skills ENABLE ROW LEVEL SECURITY;
ALTER TABLE capability_registry_skills FORCE ROW LEVEL SECURITY;
CREATE POLICY capability_registry_skills_tenant ON capability_registry_skills
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

ALTER TABLE capability_registry_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE capability_registry_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY capability_registry_versions_tenant ON capability_registry_versions
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

ALTER TABLE capability_registry_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE capability_registry_transitions FORCE ROW LEVEL SECURITY;
CREATE POLICY capability_registry_transitions_tenant ON capability_registry_transitions
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

ALTER TABLE capability_registry_review_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE capability_registry_review_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY capability_registry_review_requests_tenant ON capability_registry_review_requests
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

GRANT SELECT, INSERT ON capability_registry_skills TO jarvis_app;
GRANT SELECT, INSERT ON capability_registry_versions TO jarvis_app;
GRANT SELECT, INSERT ON capability_registry_transitions TO jarvis_app;
GRANT SELECT, INSERT ON capability_registry_review_requests TO jarvis_app;

-- Funksjonene: ingen PUBLIC-EXECUTE; kun den skrivende runtime-rollen kaller dem (trigger-funksjonene kalles aldri direkte).
REVOKE ALL ON FUNCTION capability_registry_lock(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_at_text(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_entry_hash(text, text, bigint, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_edge_rule(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_verify(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_forbid_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_versions_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_transitions_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_skill_needs_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION capability_registry_version_needs_creation() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION capability_registry_lock(text) TO jarvis_app;
GRANT EXECUTE ON FUNCTION capability_registry_at_text(timestamptz) TO jarvis_app;
GRANT EXECUTE ON FUNCTION capability_registry_entry_hash(text, text, bigint, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text) TO jarvis_app;
GRANT EXECUTE ON FUNCTION capability_registry_edge_rule(text, text, text, text, text) TO jarvis_app;
GRANT EXECUTE ON FUNCTION capability_registry_verify(text) TO jarvis_app;
