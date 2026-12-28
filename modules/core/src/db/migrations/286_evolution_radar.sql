-- WP-EV3 (HF2 EV-3): RADAR-LAGER MED PROVENIENS OG MULIGHETSKØ. DORMANT: tabellene er tomme med mindre JARVIS_EV_RADAR_PERSIST=on (apps/api).
-- Alt radarinnhold er UNTRUSTED_RESEARCH: data, aldri instruksjoner, aldri autorisasjon. Ingenting her gir verktøyautoritet, foreslår eller utfører en endring (D-397), og lagret tekst leses aldri av en modell.
--
-- D-64 (Core-vs-Adapter): Jarvis eier hele den kanoniske modellen (JARVIS_CANONICAL): elementene, verdiktene og rangeringen. Kildene er eksterne adaptere per FORMAT, uten leverandøravhengighet i kjernen.
--
-- To ORG_OWNED-tabeller (`modules/evolution-radar` er eneste skriver/leser; sletting også via erasure):
--   * `evolution_radar_items`: ett vurdert element med proveniens (kildenavn og -URL, radartype, format, adapter og versjon, hentetidspunkt, innholdsdigest, størrelse), sanert tittel og sammendrag og fakta med
--     LUKKEDE nøkler. En rad i karantene har ALDRI tittel, sammendrag eller fakta, bare digest og funnkoder. UNIQUE (tenant, kildenavn, digest): et uendret element gir aldri en ny rad. Rader er uforanderlige.
--   * `evolution_radar_opportunities`: rangert mulighet (type, neste-steg-kode, de ti faktorene, score, primærkildestatus, klassehint). Bare `status` kan endres, og bare fra `open`.
--     `evidence_ready` kan aldri være sann uten `primary_status = 'verified'`. En motsigelse (`mismatch`) gir aldri en mulighet (elementet settes i karantene).
-- Alle rader er merket (CLAUDE.md regel 4): tenant, kilde, aktør (`actor_ref`) og sveip-ID (`task_id`). Radarstoff er ikke minne og har derfor ikke noe minnerom.
-- RLS: ENABLE + FORCE, tenant-policy (USING + WITH CHECK). Oppbevaring: 180 dager (modulens sveip).
--
-- WP-SHADOW1: HVER funksjon under bærer `SET search_path = pg_catalog, public, pg_temp` selv.
-- Feilkoder fra triggerne (SQLSTATE): ER001 = element kan ikke endres, ER002 = bare status kan endres, ER003 = status kan bare gå fra open.
-- Rollback: forover-only. Eldre kode ignorerer tabellene; ingenting leser dem uten modulen, som ikke er koblet til noen kjøretid uten flagget.

-- jarvis-class: evolution_radar_items ORG_OWNED
CREATE TABLE evolution_radar_items (
  tenant_id       text NOT NULL REFERENCES tenants (tenant_id),
  item_id         text NOT NULL,
  source_name     text NOT NULL,
  source_url      text NOT NULL,
  radar_kind      text NOT NULL,
  source_format   text NOT NULL,
  adapter_id      text NOT NULL,
  adapter_version text NOT NULL,
  fetched_at      timestamptz NOT NULL,
  content_digest  text NOT NULL,
  bytes           integer NOT NULL,
  tag             text NOT NULL DEFAULT 'UNTRUSTED_RESEARCH',
  trust           text NOT NULL,
  findings        text[] NOT NULL DEFAULT '{}',
  title           text,
  summary         text,
  facts           jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_ref       text NOT NULL,
  task_id         text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT evolution_radar_items_pkey PRIMARY KEY (tenant_id, item_id),
  CONSTRAINT evolution_radar_items_unchanged_uq UNIQUE (tenant_id, source_name, content_digest),
  CONSTRAINT evolution_radar_items_id_ck CHECK (item_id ~ '^radar-item-[0-9a-f-]{36}$'),
  CONSTRAINT evolution_radar_items_source_name_ck CHECK (char_length(source_name) BETWEEN 1 AND 100),
  CONSTRAINT evolution_radar_items_source_url_ck CHECK (char_length(source_url) BETWEEN 1 AND 500 AND source_url ~ '^https://'),
  CONSTRAINT evolution_radar_items_kind_ck CHECK (radar_kind IN ('model', 'api', 'integration', 'dependency', 'security', 'hardware')),
  CONSTRAINT evolution_radar_items_format_ck CHECK (source_format IN ('text', 'atom', 'osv_json', 'registry_json')),
  CONSTRAINT evolution_radar_items_adapter_ck CHECK (adapter_id ~ '^[a-z][a-z0-9_.-]{1,59}$' AND adapter_version ~ '^[0-9][0-9.]{0,19}$'),
  CONSTRAINT evolution_radar_items_digest_ck CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT evolution_radar_items_bytes_ck CHECK (bytes BETWEEN 0 AND 1000000),
  CONSTRAINT evolution_radar_items_tag_ck CHECK (tag = 'UNTRUSTED_RESEARCH'),
  CONSTRAINT evolution_radar_items_trust_ck CHECK (trust IN ('untrusted', 'quarantined')),
  CONSTRAINT evolution_radar_items_findings_ck CHECK (
    cardinality(findings) <= 16
    AND array_position(findings, NULL) IS NULL
    AND array_to_string(findings, ',') ~ '^([a-z0-9_.:-]{1,80}(,[a-z0-9_.:-]{1,80})*)?$'
  ),
  -- Karantene lagrer KUN metadata (digest og funnkoder): aldri tittel, sammendrag eller fakta.
  CONSTRAINT evolution_radar_items_quarantine_metadata_only_ck CHECK (
    trust <> 'quarantined' OR (title IS NULL AND summary IS NULL AND facts = '{}'::jsonb AND cardinality(findings) >= 1)
  ),
  CONSTRAINT evolution_radar_items_untrusted_title_ck CHECK (trust <> 'untrusted' OR title IS NOT NULL),
  CONSTRAINT evolution_radar_items_title_ck CHECK (title IS NULL OR char_length(title) BETWEEN 1 AND 300),
  CONSTRAINT evolution_radar_items_summary_ck CHECK (summary IS NULL OR char_length(summary) <= 2000),
  CONSTRAINT evolution_radar_items_facts_ck CHECK (
    jsonb_typeof(facts) = 'object'
    AND facts - ARRAY['ecosystem', 'package', 'version', 'advisory_id', 'severity', 'published']::text[] = '{}'::jsonb
    AND NOT jsonb_path_exists(facts, '$.* ? (@.type() != "string")')
    AND octet_length(facts::text) <= 1024
  ),
  CONSTRAINT evolution_radar_items_actor_ck CHECK (actor_ref ~ '^[A-Za-z0-9._:-]{1,128}$' AND task_id ~ '^[A-Za-z0-9._:-]{1,128}$')
);
CREATE INDEX evolution_radar_items_retention_idx ON evolution_radar_items (tenant_id, fetched_at);

-- jarvis-class: evolution_radar_opportunities ORG_OWNED
CREATE TABLE evolution_radar_opportunities (
  tenant_id                          text NOT NULL REFERENCES tenants (tenant_id),
  opportunity_id                     text NOT NULL,
  item_id                            text NOT NULL,
  -- Hva muligheten gjelder, som sha256 over kildenavnet og en stabil nøkkel fra adapteren: en nyere vurdering av det samme gjør den eldre `superseded`. Aldri fritekst.
  subject_key                        text NOT NULL,
  opportunity_type                   text NOT NULL,
  next_step                          text NOT NULL,
  quality_gain                       numeric(4,3) NOT NULL,
  cost_reduction                     numeric(4,3) NOT NULL,
  reliability_gain                   numeric(4,3) NOT NULL,
  security_urgency                   numeric(4,3) NOT NULL,
  business_value                     numeric(4,3) NOT NULL,
  complexity                         numeric(4,3) NOT NULL,
  reversibility                      numeric(4,3) NOT NULL,
  blast_radius                       numeric(4,3) NOT NULL,
  credential_or_external_dependency  numeric(4,3) NOT NULL,
  evidence_quality                   numeric(4,3) NOT NULL,
  score                              numeric(4,1) NOT NULL,
  primary_status                     text NOT NULL,
  evidence_ready                     boolean NOT NULL DEFAULT false,
  class_hint                         text NOT NULL,
  status                             text NOT NULL DEFAULT 'open',
  actor_ref                          text NOT NULL,
  task_id                            text NOT NULL,
  created_at                         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT evolution_radar_opportunities_pkey PRIMARY KEY (tenant_id, opportunity_id),
  -- Sammensatt FK: en mulighet kan aldri peke på et element i en annen tenant.
  CONSTRAINT evolution_radar_opportunities_item_fk FOREIGN KEY (tenant_id, item_id) REFERENCES evolution_radar_items (tenant_id, item_id) ON DELETE CASCADE,
  CONSTRAINT evolution_radar_opportunities_id_ck CHECK (opportunity_id ~ '^radar-opp-[0-9a-f-]{36}$'),
  CONSTRAINT evolution_radar_opportunities_subject_ck CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  CONSTRAINT evolution_radar_opportunities_type_ck CHECK (opportunity_type IN ('model_candidate', 'api_deprecation', 'integration_option', 'dependency_update', 'security_advisory', 'hardware_option')),
  CONSTRAINT evolution_radar_opportunities_next_step_ck CHECK (next_step IN ('evaluate_in_model_lab', 'review_api_change', 'run_core_vs_adapter_gate', 'verify_with_primary_source', 'plan_dependency_update', 'assess_security_exposure', 'assess_hardware_need')),
  CONSTRAINT evolution_radar_opportunities_factors_ck CHECK (
    quality_gain BETWEEN 0 AND 1 AND cost_reduction BETWEEN 0 AND 1 AND reliability_gain BETWEEN 0 AND 1 AND security_urgency BETWEEN 0 AND 1 AND business_value BETWEEN 0 AND 1
    AND complexity BETWEEN 0 AND 1 AND reversibility BETWEEN 0 AND 1 AND blast_radius BETWEEN 0 AND 1 AND credential_or_external_dependency BETWEEN 0 AND 1 AND evidence_quality BETWEEN 0 AND 1
  ),
  CONSTRAINT evolution_radar_opportunities_score_ck CHECK (score BETWEEN 0 AND 100),
  CONSTRAINT evolution_radar_opportunities_primary_ck CHECK (primary_status IN ('verified', 'unverified', 'not_applicable')),
  -- En uverifisert mulighet kan ALDRI markeres evidensklar.
  CONSTRAINT evolution_radar_opportunities_evidence_ck CHECK (NOT evidence_ready OR primary_status = 'verified'),
  CONSTRAINT evolution_radar_opportunities_class_ck CHECK (class_hint IN ('E0', 'E1', 'E2', 'E3')),
  CONSTRAINT evolution_radar_opportunities_status_ck CHECK (status IN ('open', 'dismissed', 'superseded')),
  CONSTRAINT evolution_radar_opportunities_actor_ck CHECK (actor_ref ~ '^[A-Za-z0-9._:-]{1,128}$' AND task_id ~ '^[A-Za-z0-9._:-]{1,128}$')
);
CREATE INDEX evolution_radar_opportunities_item_idx ON evolution_radar_opportunities (tenant_id, item_id);
CREATE UNIQUE INDEX evolution_radar_opportunities_one_open_per_item_uq ON evolution_radar_opportunities (tenant_id, item_id) WHERE status = 'open';
CREATE INDEX evolution_radar_opportunities_open_subject_idx ON evolution_radar_opportunities (tenant_id, opportunity_type, subject_key) WHERE status = 'open';

-- Triggere -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION evolution_radar_items_forbid_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'evolution_radar_item_immutable' USING ERRCODE = 'ER001';
END
$$;
CREATE TRIGGER evolution_radar_items_immutable BEFORE UPDATE ON evolution_radar_items FOR EACH ROW EXECUTE FUNCTION evolution_radar_items_forbid_update();

CREATE FUNCTION evolution_radar_opportunities_guard_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
    RAISE EXCEPTION 'evolution_radar_only_status_may_change' USING ERRCODE = 'ER002';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND OLD.status <> 'open' THEN
    RAISE EXCEPTION 'evolution_radar_status_is_terminal' USING ERRCODE = 'ER003';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER evolution_radar_opportunities_status_only BEFORE UPDATE ON evolution_radar_opportunities FOR EACH ROW EXECUTE FUNCTION evolution_radar_opportunities_guard_update();

-- RLS og rettigheter ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

ALTER TABLE evolution_radar_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE evolution_radar_items FORCE ROW LEVEL SECURITY;
CREATE POLICY evolution_radar_items_tenant ON evolution_radar_items
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

ALTER TABLE evolution_radar_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE evolution_radar_opportunities FORCE ROW LEVEL SECURITY;
CREATE POLICY evolution_radar_opportunities_tenant ON evolution_radar_opportunities
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

GRANT SELECT, INSERT, DELETE ON evolution_radar_items TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON evolution_radar_opportunities TO jarvis_app;
GRANT UPDATE (status) ON evolution_radar_opportunities TO jarvis_app;

REVOKE ALL ON FUNCTION evolution_radar_items_forbid_update() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION evolution_radar_items_forbid_update() TO jarvis_app;
REVOKE ALL ON FUNCTION evolution_radar_opportunities_guard_update() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION evolution_radar_opportunities_guard_update() TO jarvis_app;
