-- WP-EX0b (HF4 EX-0 del b, ekspertregisteret, del a): REGISTER FOR EKSPERTPAKKER med versjoner, proveniens-projeksjoner, eval-evidens, tilbakekall, bruk og en hash-kjedet overgangslogg. DORMANT: ingen kode i api eller worker kobler registeret; kun eier-CLI-en
-- (`expert-registry`) skriver, og bare med flagget JARVIS_EXPERTISE=true. Forover-only: ingen DROP/RENAME/UPDATE av eksisterende data.
--
-- MODELL (ingen kopi av sannhet): en EKSPERT er en stabil identitet (domene, jurisdiksjoner, scope, anskaffelsesmodus); en VERSJON er uforanderlig: pakkens kanoniske JSON-tekst, og `version_id` er et innholdsavtrykk som DATABASEN regner på nytt
-- (`exv1_` + SHA-256 over domeneprefiks og teksten; speiler `versionIdOf` i biblioteket). Tilstanden til en versjon er ALDRI en kolonne: den utledes av overgangsloggen `expert_version_transitions` (registered, published, recalled, freshness_checked).
-- Projeksjonene `expert_claims` og `expert_sources` er avledet av teksten og kontrolleres mot den ved lesing; rå kildetekst lagres aldri (kun sjekksum og en ugjennomsiktig karantene-referanse).
--
-- TENANT-EID (ORG_OWNED), og HVER tabell bærer `memory_space_id`: `personal` for private pakker, ellers `business` (andre rom avvises i denne leveransen). Barnetabellene arver ekspertens rom via sammensatt fremmednøkkel og kan aldri avvike. Policyene er strengt
-- på `jarvis.tenant_id` (RLS FORCE) pluss en RESTRICTIVE romregel (`jarvis.memory_spaces`). Ingen GLOBAL/PLATFORM-tabell, ingen nullbar tenant, ingen lesevei på tvers av tenants. `version_id` er unik PER TENANT, bevisst ikke globalt.
--
-- INTEGRITET I DATABASEN SELV (siste skanse; kodevakten i modulen er primær):
--   * `expert_versions`: ID-en regnes på nytt i en CHECK; en trigger binder kolonnene (ekspert, risiko, forrige versjon, antall claims og kilder) og ekspertens domene/scope/anskaffelsesmodus til innholdet, og en utsatt kontroll krever en `registered`-overgang og
--     komplette projeksjoner ved commit. En ny versjon kan ikke endre ekspertens scope, domene eller jurisdiksjoner (ny identitet kreves).
--   * `expert_claims` og `expert_sources`: en BEFORE INSERT-vakt nekter en ny rad for en versjon som allerede har en `registered`-overgang (`already_registered`): en registrert versjon har frosne projeksjoner. Tjenestelaget setter dem inn FØR overgangen i samme transaksjon.
--   * `expert_version_transitions`: KJEDEN er per (tenant, ekspert). En BEFORE INSERT-trigger tar en rådgivende lås, setter `seq`, `prev_hash`, tid og `entry_hash` SELV (kalleren kan ikke oppgi dem) og håndhever lovlige overganger: `registered` én gang,
--     `published` kun etter `registered` og én gang, `recalled` er endelig, `freshness_checked` aldri etter `recalled`. PUBLISERINGSSPERREN: en `published`-rad krever (a) et akseptert eval-dossier for versjonen med samme digest, (b) en forbrukt v2-godkjenning i
--     `approvals` (samme tenant, kontraktsversjon 2, verktøy `expertise`, handling `publish_version`, samme `request_digest`, godkjenner-enhet og policyversjon, engangs-ID unik) og (c) en konstitusjons-digest og -versjon. En `recalled`-rad krever et tilbakekallsinnslag for samme versjon og årsak.
--   * `expert_version_transitions_verify(tenant, ekspert)` regner kjeden på nytt over de LAGREDE radene og versjonsteksten og returnerer første ødelagte `seq` (NULL = hel kjede). En skjult ekspert (feil romkontekst) gir feil, aldri et tomt «intakt».
--   * `jarvis_app` har SELECT, INSERT og DELETE: UPDATE er alltid nektet (trigger + ingen rettighet); DELETE er nektet utenom en erasure-transaksjon (`jarvis.erasure_in_progress = 'true'`, satt av ErasureService); TRUNCATE nektes av trigger og rettighet.
--
-- ÆRLIG AVGRENSNING (NOT VERIFIED): publiseringssperren er en KONSISTENSSPERRE, ikke signaturverifisering: databasen kan ikke kontrollere signaturen eller konstitusjonen (det gjør godkjenningsporten og konstitusjonsporten i koden). En skriver med fri SQL kan
-- sette erasure-GUC-en og slette, og en administrator som deaktiverer triggerne kan skrive om hele kjeden; et kuttet HALE er en gyldig, kortere kjede uten eksternt sjekkpunkt. `approvals` ryddes av retensjonen (073): overgangsraden bærer derfor beviset selv
-- (engangs-ID, digest, enhet, policyversjon, dossier-digest, konstitusjonsversjon og -digest), og `verify` krever aldri at godkjenningsraden finnes senere. Personreferanser i andres dossierer pseudonymiseres ikke ved personsletting.
--
-- WP-SHADOW1: HVER funksjon under bærer `SET search_path = pg_catalog, public, pg_temp` selv, og tabellene leses fullt kvalifisert (`public.x`). Ingen SECURITY DEFINER: alt kjører med innkallerens rettigheter og RLS.
-- Rollback: forover-only. Eldre kode ignorerer tabellene; ingenting leser dem uten eier-CLI-en, og flagget settes tilbake til `false`.

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Hjelpefunksjoner
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Alle elementene er gyldige ID-er (samme mønster som `IdSchema`), ingen NULL, høyst `p_max` elementer.
CREATE FUNCTION expert_registry_ids_ok(p_ids text[], p_max integer) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(
    p_ids IS NOT NULL
    AND pg_catalog.cardinality(p_ids) <= p_max
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(p_ids) AS e(x) WHERE e.x IS NULL OR e.x !~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
    false)
$$;

-- Lukkede feilkoder fra portene (bokstaver, tall og `_.:/-`), ingen NULL, høyst `p_max` elementer.
CREATE FUNCTION expert_registry_codes_ok(p_codes text[], p_max integer) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(
    p_codes IS NOT NULL
    AND pg_catalog.cardinality(p_codes) <= p_max
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(p_codes) AS e(x) WHERE e.x IS NULL OR e.x !~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$'),
    false)
$$;

-- Lås per (tenant, ekspert): serialiserer all skriving i en ekspert (versjoner og overganger), og tjenestelaget tar den FØR sine kontroller slik at sjekk og innsetting er atomiske. Samme nøkkel brukes av triggerne.
CREATE FUNCTION expert_registry_lock(p_tenant text, p_expert text) RETURNS void LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('jarvis_expert_registry:' || p_tenant || ':' || p_expert, 0))
$$;

-- Tiden som tekst slik den hashes (mikrosekunder, UTC): TypeScript leser samme tekst fra databasen, aldri en egen formatering.
CREATE FUNCTION expert_registry_at_text(p_at timestamptz) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$$;

-- Hash-formelen (speilet i TypeScript `transitionEntryHash`): domeneprefiks og feltene i fast rekkefølge, skilt med US (0x1f); et fravær (NULL) skrives som STX (0x02), så fravær og tom verdi aldri kan forveksles (alle verdier har låste formater uten styretegn).
CREATE FUNCTION expert_registry_entry_hash(
  p_prev text, p_tenant text, p_expert text, p_space text, p_seq bigint, p_version text, p_kind text, p_fresh text, p_reason text, p_recall text, p_nonce text, p_digest text, p_device text,
  p_policy text, p_dossier text, p_cver text, p_cdigest text, p_target text, p_actor text, p_source text, p_task text, p_session text, p_idem text, p_at_text text
) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT encode(sha256(convert_to(
    concat_ws(E'\x1f', 'jarvis.expertise.transition-chain/v1', p_prev, p_tenant, p_expert, p_space, p_seq::text, p_version, p_kind,
              coalesce(p_fresh, E'\x02'), coalesce(p_reason, E'\x02'), coalesce(p_recall, E'\x02'), coalesce(p_nonce, E'\x02'), coalesce(p_digest, E'\x02'), coalesce(p_device, E'\x02'),
              coalesce(p_policy, E'\x02'), coalesce(p_dossier, E'\x02'), coalesce(p_cver, E'\x02'), coalesce(p_cdigest, E'\x02'), coalesce(p_target, E'\x02'),
              p_actor, p_source, coalesce(p_task, E'\x02'), coalesce(p_session, E'\x02'), p_idem, p_at_text),
    'UTF8')), 'hex')
$$;

-- UPDATE og TRUNCATE er aldri tillatt (append-only). DELETE har egen vakt under (kun i en erasure-transaksjon).
CREATE FUNCTION expert_registry_forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'expert_registry:append_only %: % er forbudt', TG_TABLE_NAME, TG_OP USING ERRCODE = 'check_violation';
END;
$$;

-- DELETE kun i en erasure-transaksjon (samme transaksjonslokale GUC som 062/101/141: forsvinner ved COMMIT/ROLLBACK). Vernet stopper utilsiktet og feilaktig sletting; en app-forbindelse med fri SQL kan selv sette GUC-en (dokumentert avgrensning).
CREATE FUNCTION expert_registry_no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'expert_registry:delete_forbidden %', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Tabeller
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- jarvis-class: experts ORG_OWNED
CREATE TABLE experts (
  tenant_id         text NOT NULL REFERENCES tenants (tenant_id),
  expert_id         text NOT NULL,
  -- `personal` for private pakker (eierens personlige rom), ellers `business`. Barnetabellene arver dette via sammensatt fremmednøkkel.
  memory_space_id   text NOT NULL,
  domain            text NOT NULL,
  jurisdictions     text[] NOT NULL,
  scope_kind        text NOT NULL,
  scope_owner_ref   text,
  scope_company_ref text,
  scope_access_ref  text,
  -- Kun for `private`: personen pakken tilhører (brukes av personsletting). Ingen fremmednøkkel: en ugjennomsiktig referanse, ikke en identitet registeret eier.
  owner_person_id   text,
  acquisition_mode  text NOT NULL,
  actor_ref         text NOT NULL,
  source            text NOT NULL,
  task_id           text,
  session_id        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, expert_id),
  CONSTRAINT experts_space_key UNIQUE (tenant_id, expert_id, memory_space_id),
  CONSTRAINT experts_expert_id_ck CHECK (expert_id ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT experts_space_ck CHECK (memory_space_id IN ('personal', 'business')),
  CONSTRAINT experts_domain_ck CHECK (domain ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT experts_jurisdictions_ck CHECK (pg_catalog.cardinality(jurisdictions) BETWEEN 1 AND 30 AND pg_catalog.array_position(jurisdictions, NULL::text) IS NULL
    AND pg_catalog.array_to_string(jurisdictions, ',') ~ '^(GLOBAL|EU|[A-Z]{2}(-[A-Z0-9]{1,3})?)(,(GLOBAL|EU|[A-Z]{2}(-[A-Z0-9]{1,3})?)){0,29}$'),
  CONSTRAINT experts_acquisition_ck CHECK (acquisition_mode IN ('manual_curated', 'assisted_research', 'swarm_acquisition')),
  CONSTRAINT experts_refs_ck CHECK (
    (scope_owner_ref IS NULL OR scope_owner_ref ~ '^[a-z][a-z_]{1,15}:[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$')
    AND (scope_company_ref IS NULL OR scope_company_ref ~ '^[a-z][a-z_]{1,15}:[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$')
    AND (scope_access_ref IS NULL OR scope_access_ref ~ '^[a-z][a-z_]{1,15}:[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$')
    AND (owner_person_id IS NULL OR owner_person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$')),
  -- Scope-formen per art (NULL-sikker: hele uttrykket pakkes i COALESCE slik at en NULL aldri består CHECK-en). Scope-arten som ikke kan løses i denne leveransen finnes ikke i listen og avvises i koden før den når databasen.
  CONSTRAINT experts_scope_shape_ck CHECK (coalesce(
    (scope_kind = 'global' AND scope_owner_ref IS NULL AND scope_company_ref IS NULL AND scope_access_ref IS NULL AND owner_person_id IS NULL)
    OR (scope_kind = 'company' AND scope_owner_ref LIKE 'company:%' AND scope_company_ref = scope_owner_ref AND scope_access_ref IS NULL AND owner_person_id IS NULL)
    OR (scope_kind = 'business_unit' AND scope_owner_ref LIKE 'bu:%' AND scope_company_ref LIKE 'company:%' AND scope_access_ref IS NULL AND owner_person_id IS NULL)
    OR (scope_kind = 'restricted' AND scope_owner_ref LIKE 'company:%' AND scope_company_ref = scope_owner_ref AND scope_access_ref IS NOT NULL AND owner_person_id IS NULL)
    OR (scope_kind = 'private' AND scope_owner_ref LIKE 'user:%' AND owner_person_id IS NOT NULL AND scope_owner_ref = 'user:' || owner_person_id AND scope_access_ref IS NULL
        AND (scope_company_ref IS NULL OR scope_company_ref LIKE 'company:%')),
    false)),
  CONSTRAINT experts_private_space_ck CHECK ((scope_kind = 'private') = (memory_space_id = 'personal')),
  CONSTRAINT experts_actor_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT experts_source_ck CHECK (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT experts_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT experts_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
CREATE INDEX experts_owner_idx ON experts (tenant_id, owner_person_id) WHERE owner_person_id IS NOT NULL;

-- jarvis-class: expert_versions ORG_OWNED
CREATE TABLE expert_versions (
  tenant_id             text NOT NULL REFERENCES tenants (tenant_id),
  version_id            text NOT NULL,
  expert_id             text NOT NULL,
  memory_space_id       text NOT NULL,
  previous_version_id   text,
  -- Pakkens kanoniske JSON-tekst (validert, kanonisk rekkefølge, NFC, sorterte nøkler): nøyaktig det som er hashet. Pakketekst er ubetrodd DATA og leses aldri som instruks.
  canonical_json        text NOT NULL,
  pack_schema_version   text NOT NULL,
  risk_class            text NOT NULL,
  freshness_window_days integer NOT NULL,
  claim_count           integer NOT NULL,
  source_count          integer NOT NULL,
  -- SHA-256 (hex) over registerets egen kompileringsrapport (antall skannede felt, usynlige tegn fjernet, nøytraliserte felt, sikkerhetshendelse, ordrett-kontroll kjørt): beviser at registeret kompilerte selv.
  compile_report_digest text NOT NULL,
  actor_ref             text NOT NULL,
  source                text NOT NULL,
  task_id               text,
  session_id            text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, version_id),
  CONSTRAINT expert_versions_expert_key UNIQUE (tenant_id, expert_id, version_id),
  CONSTRAINT expert_versions_space_key UNIQUE (tenant_id, version_id, expert_id, memory_space_id),
  CONSTRAINT expert_versions_expert_fk FOREIGN KEY (tenant_id, expert_id, memory_space_id) REFERENCES experts (tenant_id, expert_id, memory_space_id),
  CONSTRAINT expert_versions_previous_fk FOREIGN KEY (tenant_id, expert_id, previous_version_id) REFERENCES expert_versions (tenant_id, expert_id, version_id),
  -- ID-en regnes på nytt av databasen (speiler `versionIdOf`): en versjon hvis tekst ikke stemmer med ID-en kan ikke lagres.
  CONSTRAINT expert_versions_id_content_ck CHECK (version_id = 'exv1_' || encode(sha256(convert_to(E'jarvis.expertise.pack-content/v1\n' || canonical_json, 'UTF8')), 'hex')),
  CONSTRAINT expert_versions_size_ck CHECK (octet_length(canonical_json) BETWEEN 2 AND 2097152),
  CONSTRAINT expert_versions_previous_ck CHECK (previous_version_id IS NULL OR (previous_version_id ~ '^exv1_[a-f0-9]{64}$' AND previous_version_id <> version_id)),
  CONSTRAINT expert_versions_schema_ck CHECK (pack_schema_version = 'expert-pack/1'),
  CONSTRAINT expert_versions_risk_ck CHECK (risk_class IN ('low', 'medium', 'high')),
  CONSTRAINT expert_versions_window_ck CHECK (freshness_window_days BETWEEN 1 AND 3650),
  CONSTRAINT expert_versions_counts_ck CHECK (claim_count BETWEEN 1 AND 5000 AND source_count BETWEEN 0 AND 2000),
  CONSTRAINT expert_versions_report_ck CHECK (compile_report_digest ~ '^[a-f0-9]{64}$'),
  CONSTRAINT expert_versions_actor_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT expert_versions_source_ck CHECK (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT expert_versions_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_versions_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);

-- jarvis-class: expert_claims ORG_OWNED
CREATE TABLE expert_claims (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  version_id       text NOT NULL,
  claim_id         text NOT NULL,
  expert_id        text NOT NULL,
  memory_space_id  text NOT NULL,
  claim_kind       text NOT NULL,
  -- Teksten ligger kun i versjonens kanoniske JSON (én kilde til sannhet); projeksjonen bærer et avtrykk så den kan kontrolleres mot teksten.
  statement_sha256 text NOT NULL,
  as_of            text NOT NULL,
  evidence_scope   text NOT NULL,
  evidence_refs    text[] NOT NULL,
  derived_from     text[] NOT NULL,
  actor_ref        text NOT NULL,
  source           text NOT NULL,
  task_id          text,
  session_id       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, version_id, claim_id),
  CONSTRAINT expert_claims_version_fk FOREIGN KEY (tenant_id, version_id, expert_id, memory_space_id) REFERENCES expert_versions (tenant_id, version_id, expert_id, memory_space_id),
  CONSTRAINT expert_claims_id_ck CHECK (claim_id ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT expert_claims_kind_ck CHECK (claim_kind IN ('fact', 'rule', 'definition', 'heuristic', 'summary', 'metric')),
  CONSTRAINT expert_claims_hash_ck CHECK (statement_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT expert_claims_as_of_ck CHECK (as_of ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  CONSTRAINT expert_claims_scope_ck CHECK (evidence_scope ~ '^[a-z][a-z_]{1,31}$'),
  CONSTRAINT expert_claims_refs_ck CHECK (expert_registry_ids_ok(evidence_refs, 100) AND expert_registry_ids_ok(derived_from, 100)),
  CONSTRAINT expert_claims_actor_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT expert_claims_source_ck CHECK (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT expert_claims_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_claims_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);

-- jarvis-class: expert_sources ORG_OWNED
CREATE TABLE expert_sources (
  tenant_id               text NOT NULL REFERENCES tenants (tenant_id),
  version_id              text NOT NULL,
  source_id               text NOT NULL,
  expert_id               text NOT NULL,
  memory_space_id         text NOT NULL,
  source_kind             text NOT NULL,
  primacy                 text NOT NULL,
  -- Generelle formater (ikke oppregnede lister): rettighets- og bevisklassene eies av biblioteket, ikke av databasen.
  evidence_class          text NOT NULL,
  checksum_sha256         text NOT NULL,
  -- Ugjennomsiktig håndtak til karantenert råmateriale (X17): rå kildetekst lagres aldri her.
  quarantine_ref          text,
  rights_export           text NOT NULL,
  rights_redistribution   text NOT NULL,
  license_expires_at      text,
  review_due_at           text,
  actor_ref               text NOT NULL,
  source                  text NOT NULL,
  task_id                 text,
  session_id              text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, version_id, source_id),
  CONSTRAINT expert_sources_version_fk FOREIGN KEY (tenant_id, version_id, expert_id, memory_space_id) REFERENCES expert_versions (tenant_id, version_id, expert_id, memory_space_id),
  CONSTRAINT expert_sources_id_ck CHECK (source_id ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT expert_sources_kind_ck CHECK (source_kind IN ('official_primary', 'standard_body', 'licensed_database', 'secondary_publication', 'company_internal', 'user_provided', 'web_other')),
  CONSTRAINT expert_sources_primacy_ck CHECK (primacy IN ('primary', 'secondary', 'tertiary')),
  CONSTRAINT expert_sources_class_ck CHECK (evidence_class ~ '^[a-z][a-z_]{1,47}$'),
  CONSTRAINT expert_sources_checksum_ck CHECK (checksum_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT expert_sources_quarantine_ck CHECK (quarantine_ref IS NULL OR quarantine_ref ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT expert_sources_rights_ck CHECK (rights_export ~ '^[a-z_]{1,24}$' AND rights_redistribution ~ '^[a-z_]{1,24}$'),
  CONSTRAINT expert_sources_license_ck CHECK (license_expires_at IS NULL OR license_expires_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{5,16}(Z|[+-][0-9]{2}:[0-9]{2})$'),
  CONSTRAINT expert_sources_review_ck CHECK (review_due_at IS NULL OR review_due_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  CONSTRAINT expert_sources_actor_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT expert_sources_source_ck CHECK (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT expert_sources_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_sources_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
CREATE INDEX expert_sources_checksum_idx ON expert_sources (tenant_id, checksum_sha256);

-- jarvis-class: expert_evals ORG_OWNED
CREATE TABLE expert_evals (
  tenant_id            text NOT NULL REFERENCES tenants (tenant_id),
  eval_id              text NOT NULL,
  expert_id            text NOT NULL,
  version_id           text NOT NULL,
  memory_space_id      text NOT NULL,
  -- `dossier`: registerets konvolutt rundt et eval-dossier (dossieret selv, innholdshash per oppgave) med portens utfall; `suite_accepted`: suite-kjedens neste ledd, som KUN rykker frem i publiseringstransaksjonen.
  row_kind             text NOT NULL,
  envelope_json        text NOT NULL,
  -- SHA-256 (hex) over domeneprefiks og teksten, regnet på nytt av databasen.
  envelope_digest      text NOT NULL,
  gate_ok              boolean,
  gate_codes           text[] NOT NULL DEFAULT '{}',
  suite_id             text,
  suite_version        integer,
  suite_digest         text,
  task_content_digest  text,
  actor_ref            text NOT NULL,
  source               text NOT NULL,
  task_id              text,
  session_id           text,
  idempotency_key      text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, eval_id),
  CONSTRAINT expert_evals_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT expert_evals_version_fk FOREIGN KEY (tenant_id, version_id, expert_id, memory_space_id) REFERENCES expert_versions (tenant_id, version_id, expert_id, memory_space_id),
  CONSTRAINT expert_evals_id_ck CHECK (eval_id ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT expert_evals_kind_ck CHECK (row_kind IN ('dossier', 'suite_accepted')),
  CONSTRAINT expert_evals_envelope_ck CHECK (octet_length(envelope_json) BETWEEN 2 AND 1048576),
  CONSTRAINT expert_evals_digest_ck CHECK (envelope_digest = encode(sha256(convert_to(E'jarvis.expertise.eval-envelope/v1\n' || envelope_json, 'UTF8')), 'hex')),
  CONSTRAINT expert_evals_codes_ck CHECK (expert_registry_codes_ok(gate_codes, 200)),
  CONSTRAINT expert_evals_shape_ck CHECK (coalesce(
    (row_kind = 'dossier' AND gate_ok IS NOT NULL AND suite_id IS NULL AND suite_version IS NULL AND suite_digest IS NULL AND task_content_digest IS NULL)
    OR (row_kind = 'suite_accepted' AND gate_ok IS NULL AND suite_id IS NOT NULL AND suite_version IS NOT NULL AND suite_digest IS NOT NULL AND task_content_digest IS NOT NULL AND pg_catalog.cardinality(gate_codes) = 0),
    false)),
  CONSTRAINT expert_evals_suite_ck CHECK ((suite_id IS NULL OR suite_id ~ '^[a-z0-9][a-z0-9_.-]{0,79}$') AND (suite_version IS NULL OR suite_version BETWEEN 1 AND 1000000)
    AND (suite_digest IS NULL OR suite_digest ~ '^[a-f0-9]{64}$') AND (task_content_digest IS NULL OR task_content_digest ~ '^[a-f0-9]{64}$')),
  CONSTRAINT expert_evals_actor_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT expert_evals_source_ck CHECK (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT expert_evals_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_evals_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_evals_key_ck CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
);
CREATE INDEX expert_evals_version_idx ON expert_evals (tenant_id, expert_id, version_id, row_kind);
CREATE INDEX expert_evals_suite_idx ON expert_evals (tenant_id, expert_id, suite_id, suite_version) WHERE row_kind = 'suite_accepted';

-- jarvis-class: expert_recall_events ORG_OWNED
CREATE TABLE expert_recall_events (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  recall_id        text NOT NULL,
  expert_id        text NOT NULL,
  version_id       text NOT NULL,
  memory_space_id  text NOT NULL,
  reason           text NOT NULL,
  -- SHA-256 (hex) over tilbakekallsplanen (berørte bruksinnslag, hurtigbuffere og avledede artefakter) og antall berørte bruksinnslag.
  plan_digest      text NOT NULL,
  impact_count     integer NOT NULL,
  actor_ref        text NOT NULL,
  source           text NOT NULL,
  task_id          text,
  session_id       text,
  idempotency_key  text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, recall_id),
  CONSTRAINT expert_recall_events_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT expert_recall_events_version_fk FOREIGN KEY (tenant_id, version_id, expert_id, memory_space_id) REFERENCES expert_versions (tenant_id, version_id, expert_id, memory_space_id),
  CONSTRAINT expert_recall_events_id_ck CHECK (recall_id ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT expert_recall_events_reason_ck CHECK (reason IN ('security_incident', 'factual_defect', 'rights_breach', 'scope_contamination', 'invalid_anchor', 'poisoned_source')),
  CONSTRAINT expert_recall_events_plan_ck CHECK (plan_digest ~ '^[a-f0-9]{64}$' AND impact_count BETWEEN 0 AND 100000000),
  CONSTRAINT expert_recall_events_actor_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT expert_recall_events_source_ck CHECK (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT expert_recall_events_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_recall_events_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_recall_events_key_ck CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
);
-- Brukes av overgangsloggens FK (en `recalled`-rad peker på sitt tilbakekallsinnslag).
CREATE UNIQUE INDEX expert_recall_events_version_key ON expert_recall_events (tenant_id, recall_id, expert_id, version_id);

-- jarvis-class: expert_usage_events ORG_OWNED
CREATE TABLE expert_usage_events (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  event_id         text NOT NULL,
  expert_id        text NOT NULL,
  version_id       text NOT NULL,
  memory_space_id  text NOT NULL,
  kind             text NOT NULL,
  action_class     text,
  binding          boolean NOT NULL,
  risk_class       text NOT NULL,
  company_ref      text,
  occurred_at      text NOT NULL,
  -- Ugjennomsiktig referanse til revisjonsinnslaget eller beslutningen (påkrevd: bruken må kunne spores).
  audit_ref        text NOT NULL,
  actor_ref        text NOT NULL,
  source           text NOT NULL,
  task_id          text,
  session_id       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT expert_usage_events_version_fk FOREIGN KEY (tenant_id, version_id, expert_id, memory_space_id) REFERENCES expert_versions (tenant_id, version_id, expert_id, memory_space_id),
  CONSTRAINT expert_usage_events_id_ck CHECK (event_id ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT expert_usage_events_kind_ck CHECK (kind IN ('output', 'recommendation', 'decision', 'tool_action')),
  CONSTRAINT expert_usage_events_class_ck CHECK (action_class IS NULL OR action_class IN ('A', 'B', 'C', 'D')),
  CONSTRAINT expert_usage_events_shape_ck CHECK ((kind = 'tool_action') = (action_class IS NOT NULL) AND (NOT binding OR kind = 'tool_action')),
  CONSTRAINT expert_usage_events_risk_ck CHECK (risk_class IN ('low', 'medium', 'high')),
  CONSTRAINT expert_usage_events_company_ck CHECK (company_ref IS NULL OR company_ref ~ '^[a-z][a-z_]{1,15}:[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT expert_usage_events_at_ck CHECK (occurred_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{5,16}(Z|[+-][0-9]{2}:[0-9]{2})$'),
  CONSTRAINT expert_usage_events_audit_ck CHECK (audit_ref ~ '^[a-z0-9][a-z0-9_.-]{0,79}$'),
  CONSTRAINT expert_usage_events_actor_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT expert_usage_events_source_ck CHECK (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT expert_usage_events_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_usage_events_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
CREATE INDEX expert_usage_events_version_idx ON expert_usage_events (tenant_id, expert_id, version_id);

-- jarvis-class: expert_version_transitions ORG_OWNED
CREATE TABLE expert_version_transitions (
  tenant_id           text NOT NULL REFERENCES tenants (tenant_id),
  expert_id           text NOT NULL,
  -- Kjedens rekkefølge PER (tenant, ekspert): settes av triggeren, aldri av kalleren.
  seq                 bigint NOT NULL,
  version_id          text NOT NULL,
  memory_space_id     text NOT NULL,
  kind                text NOT NULL,
  freshness_outcome   text,
  recall_reason       text,
  recall_id           text,
  -- BEVISET for en publisering (alt tilhører `published`-raden; `approvals` ryddes av retensjonen, så raden bærer beviset selv):
  approval_nonce      text,
  request_digest      text,
  approver_device_id  text,
  policy_version      integer,
  dossier_digest      text,
  constitution_version integer,
  constitution_digest text,
  target_scope        text,
  actor_ref           text NOT NULL,
  source              text NOT NULL,
  task_id             text,
  session_id          text,
  idempotency_key     text NOT NULL,
  at                  timestamptz NOT NULL,
  prev_hash           text NOT NULL,
  entry_hash          text NOT NULL,
  PRIMARY KEY (tenant_id, expert_id, seq),
  CONSTRAINT expert_version_transitions_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT expert_version_transitions_approval_once UNIQUE (tenant_id, approval_nonce),
  CONSTRAINT expert_version_transitions_version_fk FOREIGN KEY (tenant_id, version_id, expert_id, memory_space_id) REFERENCES expert_versions (tenant_id, version_id, expert_id, memory_space_id),
  CONSTRAINT expert_version_transitions_recall_fk FOREIGN KEY (tenant_id, recall_id, expert_id, version_id) REFERENCES expert_recall_events (tenant_id, recall_id, expert_id, version_id),
  CONSTRAINT expert_version_transitions_seq_ck CHECK (seq >= 1),
  CONSTRAINT expert_version_transitions_kind_ck CHECK (kind IN ('registered', 'published', 'recalled', 'freshness_checked')),
  CONSTRAINT expert_version_transitions_hash_ck CHECK (prev_hash ~ '^[a-f0-9]{64}$' AND entry_hash ~ '^[a-f0-9]{64}$'),
  -- Hver art bærer NØYAKTIG sine egne felt (NULL-sikker).
  CONSTRAINT expert_version_transitions_shape_ck CHECK (coalesce(
    (kind = 'registered' AND freshness_outcome IS NULL AND recall_reason IS NULL AND recall_id IS NULL AND approval_nonce IS NULL AND request_digest IS NULL AND approver_device_id IS NULL
      AND policy_version IS NULL AND dossier_digest IS NULL AND constitution_version IS NULL AND constitution_digest IS NULL AND target_scope IS NULL)
    OR (kind = 'published' AND freshness_outcome IS NULL AND recall_reason IS NULL AND recall_id IS NULL AND approval_nonce IS NOT NULL AND request_digest IS NOT NULL AND approver_device_id IS NOT NULL
      AND policy_version IS NOT NULL AND dossier_digest IS NOT NULL AND constitution_version IS NOT NULL AND constitution_digest IS NOT NULL AND target_scope IS NOT NULL)
    OR (kind = 'recalled' AND freshness_outcome IS NULL AND recall_reason IS NOT NULL AND recall_id IS NOT NULL AND approval_nonce IS NULL AND request_digest IS NULL AND approver_device_id IS NULL
      AND policy_version IS NULL AND dossier_digest IS NULL AND constitution_version IS NULL AND constitution_digest IS NULL AND target_scope IS NULL)
    OR (kind = 'freshness_checked' AND freshness_outcome IS NOT NULL AND recall_reason IS NULL AND recall_id IS NULL AND approval_nonce IS NULL AND request_digest IS NULL AND approver_device_id IS NULL
      AND policy_version IS NULL AND dossier_digest IS NULL AND constitution_version IS NULL AND constitution_digest IS NULL AND target_scope IS NULL),
    false)),
  CONSTRAINT expert_version_transitions_fresh_ck CHECK (freshness_outcome IS NULL OR freshness_outcome IN ('verified', 'failed', 'source_changed')),
  CONSTRAINT expert_version_transitions_reason_ck CHECK (recall_reason IS NULL OR recall_reason IN ('security_incident', 'factual_defect', 'rights_breach', 'scope_contamination', 'invalid_anchor', 'poisoned_source')),
  CONSTRAINT expert_version_transitions_proof_ck CHECK (
    (approval_nonce IS NULL OR approval_nonce ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$')
    AND (request_digest IS NULL OR request_digest ~ '^[a-f0-9]{64}$')
    AND (approver_device_id IS NULL OR approver_device_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
    AND (policy_version IS NULL OR policy_version >= 0)
    AND (dossier_digest IS NULL OR dossier_digest ~ '^[a-f0-9]{64}$')
    AND (constitution_version IS NULL OR constitution_version >= 1)
    AND (constitution_digest IS NULL OR constitution_digest ~ '^[a-f0-9]{64}$')
    AND (target_scope IS NULL OR target_scope IN ('global', 'company', 'business_unit', 'restricted', 'private'))),
  CONSTRAINT expert_version_transitions_actor_ck CHECK (actor_ref ~ '^(user|service):[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$'),
  CONSTRAINT expert_version_transitions_source_ck CHECK (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT expert_version_transitions_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_version_transitions_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT expert_version_transitions_key_ck CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
);
-- Maks ÉN `registered`, `published` og `recalled` per versjon (siste skanse i tillegg til triggeren).
CREATE UNIQUE INDEX expert_version_transitions_once ON expert_version_transitions (tenant_id, expert_id, version_id, kind) WHERE kind IN ('registered', 'published', 'recalled');
CREATE INDEX expert_version_transitions_version_idx ON expert_version_transitions (tenant_id, expert_id, version_id, seq);

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Vern mot UPDATE, TRUNCATE og DELETE utenom erasure
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

CREATE TRIGGER experts_no_update BEFORE UPDATE ON experts FOR EACH ROW EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER experts_no_truncate BEFORE TRUNCATE ON experts FOR EACH STATEMENT EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER experts_no_delete BEFORE DELETE ON experts FOR EACH ROW EXECUTE FUNCTION expert_registry_no_delete();
CREATE TRIGGER expert_versions_no_update BEFORE UPDATE ON expert_versions FOR EACH ROW EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_versions_no_truncate BEFORE TRUNCATE ON expert_versions FOR EACH STATEMENT EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_versions_no_delete BEFORE DELETE ON expert_versions FOR EACH ROW EXECUTE FUNCTION expert_registry_no_delete();
CREATE TRIGGER expert_claims_no_update BEFORE UPDATE ON expert_claims FOR EACH ROW EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_claims_no_truncate BEFORE TRUNCATE ON expert_claims FOR EACH STATEMENT EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_claims_no_delete BEFORE DELETE ON expert_claims FOR EACH ROW EXECUTE FUNCTION expert_registry_no_delete();
CREATE TRIGGER expert_sources_no_update BEFORE UPDATE ON expert_sources FOR EACH ROW EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_sources_no_truncate BEFORE TRUNCATE ON expert_sources FOR EACH STATEMENT EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_sources_no_delete BEFORE DELETE ON expert_sources FOR EACH ROW EXECUTE FUNCTION expert_registry_no_delete();
CREATE TRIGGER expert_evals_no_update BEFORE UPDATE ON expert_evals FOR EACH ROW EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_evals_no_truncate BEFORE TRUNCATE ON expert_evals FOR EACH STATEMENT EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_evals_no_delete BEFORE DELETE ON expert_evals FOR EACH ROW EXECUTE FUNCTION expert_registry_no_delete();
CREATE TRIGGER expert_recall_events_no_update BEFORE UPDATE ON expert_recall_events FOR EACH ROW EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_recall_events_no_truncate BEFORE TRUNCATE ON expert_recall_events FOR EACH STATEMENT EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_recall_events_no_delete BEFORE DELETE ON expert_recall_events FOR EACH ROW EXECUTE FUNCTION expert_registry_no_delete();
CREATE TRIGGER expert_usage_events_no_update BEFORE UPDATE ON expert_usage_events FOR EACH ROW EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_usage_events_no_truncate BEFORE TRUNCATE ON expert_usage_events FOR EACH STATEMENT EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_usage_events_no_delete BEFORE DELETE ON expert_usage_events FOR EACH ROW EXECUTE FUNCTION expert_registry_no_delete();
CREATE TRIGGER expert_version_transitions_no_update BEFORE UPDATE ON expert_version_transitions FOR EACH ROW EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_version_transitions_no_truncate BEFORE TRUNCATE ON expert_version_transitions FOR EACH STATEMENT EXECUTE FUNCTION expert_registry_forbid_mutation();
CREATE TRIGGER expert_version_transitions_no_delete BEFORE DELETE ON expert_version_transitions FOR EACH ROW EXECUTE FUNCTION expert_registry_no_delete();

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Versjonsvakten: binder kolonnene og ekspertens identitet til innholdet
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION expert_registry_versions_before_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e record;
  v jsonb;
  pack_jurisdictions text[];
BEGIN
  PERFORM public.expert_registry_lock(NEW.tenant_id, NEW.expert_id);
  SELECT x.domain, x.jurisdictions, x.scope_kind, x.scope_owner_ref, x.scope_company_ref, x.scope_access_ref, x.acquisition_mode, x.memory_space_id
    INTO e FROM public.experts x WHERE x.tenant_id = NEW.tenant_id AND x.expert_id = NEW.expert_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'expert_registry:expert_unknown' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    v := NEW.canonical_json::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'expert_registry:pack_not_json' USING ERRCODE = 'check_violation';
  END;
  IF pg_catalog.jsonb_typeof(v) IS DISTINCT FROM 'object' OR pg_catalog.jsonb_typeof(v -> 'expert') IS DISTINCT FROM 'object'
     OR pg_catalog.jsonb_typeof(v -> 'claims') IS DISTINCT FROM 'array' OR pg_catalog.jsonb_typeof(v -> 'sources') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'expert_registry:pack_shape' USING ERRCODE = 'check_violation';
  END IF;
  IF (v #>> '{expert,expert_id}') IS DISTINCT FROM NEW.expert_id OR (v #>> '{expert,schema_version}') IS DISTINCT FROM NEW.pack_schema_version
     OR (v #>> '{expert,risk_class}') IS DISTINCT FROM NEW.risk_class OR (v #>> '{expert,previous_version_id}') IS DISTINCT FROM NEW.previous_version_id
     OR (v #>> '{expert,freshness_window_days}') IS DISTINCT FROM NEW.freshness_window_days::text
     OR pg_catalog.jsonb_array_length(v -> 'claims') <> NEW.claim_count OR pg_catalog.jsonb_array_length(v -> 'sources') <> NEW.source_count THEN
    RAISE EXCEPTION 'expert_registry:content_binding_mismatch' USING ERRCODE = 'check_violation';
  END IF;
  -- Ekspertens identitet kan ikke endres av en ny versjon (scope, domene, jurisdiksjoner, anskaffelsesmodus): en endring krever en ny ekspert.
  pack_jurisdictions := ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v #> '{expert,jurisdictions}'));
  IF (v #>> '{expert,domain}') IS DISTINCT FROM e.domain OR (v #>> '{expert,acquisition_mode}') IS DISTINCT FROM e.acquisition_mode
     OR (v #>> '{expert,scope,kind}') IS DISTINCT FROM e.scope_kind OR (v #>> '{expert,scope,owner_ref}') IS DISTINCT FROM e.scope_owner_ref
     OR (v #>> '{expert,scope,company_ref}') IS DISTINCT FROM e.scope_company_ref OR (v #>> '{expert,scope,access_ref}') IS DISTINCT FROM e.scope_access_ref
     OR NOT (pack_jurisdictions @> e.jurisdictions AND e.jurisdictions @> pack_jurisdictions) OR NEW.memory_space_id IS DISTINCT FROM e.memory_space_id THEN
    RAISE EXCEPTION 'expert_registry:expert_identity_mismatch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER expert_versions_guard BEFORE INSERT ON expert_versions FOR EACH ROW EXECUTE FUNCTION expert_registry_versions_before_insert();

-- Utsatte kontroller ved commit: en ekspert uten versjon, en versjon uten `registered`-overgang og en versjon med ufullstendige projeksjoner kan aldri committes.
CREATE FUNCTION expert_registry_expert_needs_version() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.expert_versions v WHERE v.tenant_id = NEW.tenant_id AND v.expert_id = NEW.expert_id) THEN
    RAISE EXCEPTION 'expert_registry:expert_without_version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER expert_registry_expert_needs_version AFTER INSERT ON experts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION expert_registry_expert_needs_version();

CREATE FUNCTION expert_registry_version_needs_registration() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.expert_version_transitions t WHERE t.tenant_id = NEW.tenant_id AND t.expert_id = NEW.expert_id AND t.version_id = NEW.version_id AND t.kind = 'registered') THEN
    RAISE EXCEPTION 'expert_registry:version_without_registration' USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.expert_claims c WHERE c.tenant_id = NEW.tenant_id AND c.version_id = NEW.version_id) <> NEW.claim_count
     OR (SELECT pg_catalog.count(*) FROM public.expert_sources s WHERE s.tenant_id = NEW.tenant_id AND s.version_id = NEW.version_id) <> NEW.source_count THEN
    RAISE EXCEPTION 'expert_registry:projection_incomplete' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER expert_registry_version_needs_registration AFTER INSERT ON expert_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION expert_registry_version_needs_registration();

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Projeksjonsvakten: en registrert versjon har frosne projeksjoner
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Telle- og fullstendighetskontrollen over kjører kun når versjonsraden settes inn, så uten denne vakten kunne en senere transaksjon legge ekstra claims eller kilder til en versjon som allerede er registrert, og projeksjonene ville vært større enn teksten og tellerne.
-- Tjenestelaget setter inn claims og kilder FØR `registered`-overgangen i samme transaksjon, så en lovlig registrering rammes aldri. Vakten tar ekspertlåsen som de andre vaktene (re-entrant i samme transaksjon).
CREATE FUNCTION expert_registry_projection_before_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM public.expert_registry_lock(NEW.tenant_id, NEW.expert_id);
  IF EXISTS (SELECT 1 FROM public.expert_version_transitions t WHERE t.tenant_id = NEW.tenant_id AND t.expert_id = NEW.expert_id AND t.version_id = NEW.version_id AND t.kind = 'registered') THEN
    RAISE EXCEPTION 'expert_registry:already_registered' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER expert_claims_guard BEFORE INSERT ON expert_claims FOR EACH ROW EXECUTE FUNCTION expert_registry_projection_before_insert();
CREATE TRIGGER expert_sources_guard BEFORE INSERT ON expert_sources FOR EACH ROW EXECUTE FUNCTION expert_registry_projection_before_insert();

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Overgangsvakten: lås, lovlige overganger, publiseringssperre og hash-kjede
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION expert_registry_transitions_before_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  ver_space text;
  last_seq bigint;
  last_hash text;
  was_registered boolean;
  was_published boolean;
  was_recalled boolean;
BEGIN
  PERFORM public.expert_registry_lock(NEW.tenant_id, NEW.expert_id);

  SELECT v.memory_space_id INTO ver_space FROM public.expert_versions v WHERE v.tenant_id = NEW.tenant_id AND v.expert_id = NEW.expert_id AND v.version_id = NEW.version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'expert_registry:version_unknown' USING ERRCODE = 'check_violation';
  END IF;
  IF ver_space IS DISTINCT FROM NEW.memory_space_id THEN
    RAISE EXCEPTION 'expert_registry:space_mismatch' USING ERRCODE = 'check_violation';
  END IF;

  SELECT coalesce(pg_catalog.bool_or(t.kind = 'registered'), false), coalesce(pg_catalog.bool_or(t.kind = 'published'), false), coalesce(pg_catalog.bool_or(t.kind = 'recalled'), false)
    INTO was_registered, was_published, was_recalled
    FROM public.expert_version_transitions t WHERE t.tenant_id = NEW.tenant_id AND t.expert_id = NEW.expert_id AND t.version_id = NEW.version_id;

  IF NEW.kind = 'registered' THEN
    IF was_registered THEN
      RAISE EXCEPTION 'expert_registry:already_registered' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NOT was_registered THEN
      RAISE EXCEPTION 'expert_registry:not_registered' USING ERRCODE = 'check_violation';
    END IF;
    IF was_recalled THEN
      RAISE EXCEPTION 'expert_registry:recalled_is_final' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.kind = 'published' THEN
    IF was_published THEN
      RAISE EXCEPTION 'expert_registry:already_published' USING ERRCODE = 'check_violation';
    END IF;
    -- PUBLISERINGSSPERREN (a): et akseptert eval-dossier for NØYAKTIG denne versjonen, med digesten raden oppgir.
    IF NOT EXISTS (
      SELECT 1 FROM public.expert_evals ev
       WHERE ev.tenant_id = NEW.tenant_id AND ev.expert_id = NEW.expert_id AND ev.version_id = NEW.version_id AND ev.row_kind = 'dossier' AND ev.gate_ok IS TRUE AND ev.envelope_digest = NEW.dossier_digest
    ) THEN
      RAISE EXCEPTION 'expert_registry:dossier_missing' USING ERRCODE = 'check_violation';
    END IF;
    -- (b): en FORBRUKT v2-godkjenning i samme tenant (invoker-RLS gjelder: kun egen tenants rader er synlige) bundet til denne handlingen, digesten, enheten og policyversjonen. Engangs-ID-en er unik per tenant (UNIQUE) og i `approvals` (PRIMARY KEY).
    IF NOT EXISTS (
      SELECT 1 FROM public.approvals a
       WHERE a.tenant_id = NEW.tenant_id AND a.nonce = NEW.approval_nonce AND a.contract_version = 2 AND a.tool_id = 'expertise' AND a.action = 'publish_version'
         AND a.request_digest = NEW.request_digest AND a.approving_device_id = NEW.approver_device_id AND a.policy_version = NEW.policy_version
    ) THEN
      RAISE EXCEPTION 'expert_registry:approval_missing' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.kind = 'recalled' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.expert_recall_events r
       WHERE r.tenant_id = NEW.tenant_id AND r.recall_id = NEW.recall_id AND r.expert_id = NEW.expert_id AND r.version_id = NEW.version_id AND r.reason = NEW.recall_reason
    ) THEN
      RAISE EXCEPTION 'expert_registry:recall_event_missing' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  SELECT t.seq, t.entry_hash INTO last_seq, last_hash FROM public.expert_version_transitions t WHERE t.tenant_id = NEW.tenant_id AND t.expert_id = NEW.expert_id ORDER BY t.seq DESC LIMIT 1;
  NEW.seq := coalesce(last_seq, 0) + 1;
  NEW.prev_hash := coalesce(last_hash, pg_catalog.repeat('0', 64));
  NEW.at := pg_catalog.clock_timestamp();
  NEW.entry_hash := public.expert_registry_entry_hash(
    NEW.prev_hash, NEW.tenant_id, NEW.expert_id, NEW.memory_space_id, NEW.seq, NEW.version_id, NEW.kind, NEW.freshness_outcome, NEW.recall_reason, NEW.recall_id, NEW.approval_nonce, NEW.request_digest,
    NEW.approver_device_id, NEW.policy_version::text, NEW.dossier_digest, NEW.constitution_version::text, NEW.constitution_digest, NEW.target_scope, NEW.actor_ref, NEW.source, NEW.task_id, NEW.session_id,
    NEW.idempotency_key, public.expert_registry_at_text(NEW.at));
  RETURN NEW;
END;
$$;
CREATE TRIGGER expert_version_transitions_guard BEFORE INSERT ON expert_version_transitions FOR EACH ROW EXECUTE FUNCTION expert_registry_transitions_before_insert();

-- Verifisering av én ekspertkjede: seq uten hull fra 1, prev_hash-lenken, entry_hash regnet på nytt, og at versjonsraden finnes og at teksten stemmer med ID-en. Returnerer første ødelagte `seq`, ellers NULL. Under RLS MÅ tenant-konteksten
-- være tenanten som verifiseres, og ekspertens rom må være synlig (ellers ville en tom, filtrert mengde gitt et vakuøst «intakt»).
CREATE FUNCTION expert_version_transitions_verify(p_tenant text, p_expert text) RETURNS bigint LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r record;
  expected_prev text := pg_catalog.repeat('0', 64);
  expected_seq bigint := 1;
BEGIN
  IF pg_catalog.row_security_active('public.expert_version_transitions'::regclass) THEN
    IF pg_catalog.current_setting('jarvis.tenant_id', true) IS DISTINCT FROM p_tenant THEN
      RAISE EXCEPTION 'expert_registry:tenant_context_mismatch' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.experts x WHERE x.tenant_id = p_tenant AND x.expert_id = p_expert) THEN
      RAISE EXCEPTION 'expert_registry:expert_not_visible' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  FOR r IN
    SELECT t.*, public.expert_registry_at_text(t.at) AS at_text, v.canonical_json AS version_json, v.memory_space_id AS version_space
      FROM public.expert_version_transitions t
      LEFT JOIN public.expert_versions v ON v.tenant_id = t.tenant_id AND v.expert_id = t.expert_id AND v.version_id = t.version_id
     WHERE t.tenant_id = p_tenant AND t.expert_id = p_expert ORDER BY t.seq
  LOOP
    IF r.seq <> expected_seq OR r.prev_hash <> expected_prev
       OR r.version_json IS NULL OR r.version_space IS DISTINCT FROM r.memory_space_id
       OR r.version_id <> 'exv1_' || encode(sha256(convert_to(E'jarvis.expertise.pack-content/v1\n' || r.version_json, 'UTF8')), 'hex')
       OR r.entry_hash <> public.expert_registry_entry_hash(
            r.prev_hash, r.tenant_id, r.expert_id, r.memory_space_id, r.seq, r.version_id, r.kind, r.freshness_outcome, r.recall_reason, r.recall_id, r.approval_nonce, r.request_digest,
            r.approver_device_id, r.policy_version::text, r.dossier_digest, r.constitution_version::text, r.constitution_digest, r.target_scope, r.actor_ref, r.source, r.task_id, r.session_id,
            r.idempotency_key, r.at_text) THEN
      RETURN r.seq;
    END IF;
    expected_prev := r.entry_hash;
    expected_seq := expected_seq + 1;
  END LOOP;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- RLS (FORCE: også tabelleieren) og rettigheter (SELECT, INSERT og DELETE; aldri UPDATE/TRUNCATE/REFERENCES/TRIGGER)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

ALTER TABLE experts ENABLE ROW LEVEL SECURITY;
ALTER TABLE experts FORCE ROW LEVEL SECURITY;
CREATE POLICY experts_tenant ON experts
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY experts_space ON experts AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE expert_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE expert_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY expert_versions_tenant ON expert_versions
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY expert_versions_space ON expert_versions AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE expert_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE expert_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY expert_claims_tenant ON expert_claims
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY expert_claims_space ON expert_claims AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE expert_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE expert_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY expert_sources_tenant ON expert_sources
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY expert_sources_space ON expert_sources AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE expert_evals ENABLE ROW LEVEL SECURITY;
ALTER TABLE expert_evals FORCE ROW LEVEL SECURITY;
CREATE POLICY expert_evals_tenant ON expert_evals
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY expert_evals_space ON expert_evals AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE expert_recall_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE expert_recall_events FORCE ROW LEVEL SECURITY;
CREATE POLICY expert_recall_events_tenant ON expert_recall_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY expert_recall_events_space ON expert_recall_events AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE expert_usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE expert_usage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY expert_usage_events_tenant ON expert_usage_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY expert_usage_events_space ON expert_usage_events AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE expert_version_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE expert_version_transitions FORCE ROW LEVEL SECURITY;
CREATE POLICY expert_version_transitions_tenant ON expert_version_transitions
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY expert_version_transitions_space ON expert_version_transitions AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

-- DELETE-granten er der for erasure (lovlig bruk); triggeren over nekter all annen sletting.
GRANT SELECT, INSERT, DELETE ON experts TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON expert_versions TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON expert_claims TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON expert_sources TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON expert_evals TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON expert_recall_events TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON expert_usage_events TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON expert_version_transitions TO jarvis_app;

-- Funksjonene: ingen PUBLIC-EXECUTE; kun den skrivende runtime-rollen kaller hjelperne (trigger-funksjonene kalles aldri direkte).
REVOKE ALL ON FUNCTION expert_registry_ids_ok(text[], integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_codes_ok(text[], integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_lock(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_at_text(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_entry_hash(text, text, text, text, bigint, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_forbid_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_no_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_versions_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_expert_needs_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_version_needs_registration() FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_projection_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_registry_transitions_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION expert_version_transitions_verify(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION expert_registry_ids_ok(text[], integer) TO jarvis_app;
GRANT EXECUTE ON FUNCTION expert_registry_codes_ok(text[], integer) TO jarvis_app;
GRANT EXECUTE ON FUNCTION expert_registry_lock(text, text) TO jarvis_app;
GRANT EXECUTE ON FUNCTION expert_registry_at_text(timestamptz) TO jarvis_app;
GRANT EXECUTE ON FUNCTION expert_registry_entry_hash(text, text, text, text, bigint, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text) TO jarvis_app;
GRANT EXECUTE ON FUNCTION expert_version_transitions_verify(text, text) TO jarvis_app;
