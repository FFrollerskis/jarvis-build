-- WP-MC6b (HF3 §7/§13.3, D-497): MODELLEVERANDØRREGISTERET (plattformglobalt). EXPAND-ONLY (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data). Flagget `JARVIS_MC_AI_EGRESS` (off/observe/enforce) styrer hva KODEN gjør med tabellene;
-- databasevaktene under gjelder alltid.
--
-- HVA: `model_provider_registry` er plattformens metadata om hver (leverandør, tjeneste): lokalitet, juridisk enhet, regioner, DPA-status, overføringsgrunnlag, treningsbruk, oppbevaring, nullretensjon, høyeste tillatte dataklasse (S0-S3), verifiseringsstatus med
-- evidensreferanse og ansvarlig, av/på og de vertene nyttelasten får gå til. `subprocessors` er underdatabehandlerne (per leverandør, eller plattformens egne tjenester når `provider_id` er NULL). Begge er VERSJONERTE og APPEND-ONLY: en endring er en ny rad med
-- neste versjonsnummer, og historikken kan aldri endres eller slettes (heller ikke av admin). Gjeldende rad er den høyeste versjonen.
-- INGEN hemmelighet, avtaletekst eller personopplysning finnes i noen kolonne: kun lukkede koder, formatsjekkede referanser og vertsnavn. Juridiske fakta er EXTERNAL_CANONICAL (eier/jus); registeret er JARVIS_CANONICAL metadata (D-64: ingen ny leverandør).
--
-- Klassifisering (MC8a): begge GLOBAL (plattformbred, ingen tenant-/personkolonne). Rettigheter (minste privilegium): runtime-rollen har KUN SELECT; all skriving er en admin-/CLI-handling (`ops/nas/ai-egress.sh`). Ingen SECURITY DEFINER; hver funksjon har
-- `SET search_path` i sin egen definisjon (WP-SHADOW1).
--
-- Rollback: forover-only. Tabellene kan stå urørt: eldre kode ignorerer dem, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC6B_AI_EGRESS.md.

-- jarvis-class: model_provider_registry GLOBAL
CREATE TABLE model_provider_registry (
  provider_id              text        NOT NULL,
  service                  text        NOT NULL,
  registry_version         integer     NOT NULL,
  locality                 text        NOT NULL,
  display_name             text        NOT NULL,
  -- NULL = ukjent/ikke registrert.
  legal_entity             text,
  regions                  text[]      NOT NULL DEFAULT '{}',
  dpa_status               text        NOT NULL DEFAULT 'NOT_VERIFIED',
  transfer_basis           text        NOT NULL DEFAULT 'NOT_VERIFIED',
  training_use             text        NOT NULL DEFAULT 'NOT_VERIFIED',
  retention_terms          text        NOT NULL DEFAULT 'NOT_VERIFIED',
  zero_retention           text        NOT NULL DEFAULT 'UNKNOWN',
  max_data_class           text        NOT NULL,
  verification_status      text        NOT NULL DEFAULT 'NOT_VERIFIED',
  verified_at              timestamptz,
  verification_expires_at  timestamptz,
  verification_owner       text,
  evidence_ref             text,
  enabled                  boolean     NOT NULL DEFAULT true,
  -- Vertene nyttelasten får gå til når adressen kan overstyres av miljøet (tom liste = ingen overstyrbar adresse registrert).
  endpoint_hosts           text[]      NOT NULL DEFAULT '{}',
  changed_by               text        NOT NULL,
  change_reason            text        NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider_id, service, registry_version),
  CONSTRAINT model_provider_registry_provider_ck CHECK (provider_id ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT model_provider_registry_service_ck CHECK (service IN ('llm', 'stt', 'tts', 'image', 'video', 'embedding')),
  CONSTRAINT model_provider_registry_version_ck CHECK (registry_version >= 1),
  CONSTRAINT model_provider_registry_locality_ck CHECK (locality IN ('local', 'external')),
  CONSTRAINT model_provider_registry_name_ck CHECK (display_name ~ '^[A-Za-z0-9][A-Za-z0-9 .,()/_+-]{0,79}$'),
  CONSTRAINT model_provider_registry_legal_ck CHECK (legal_entity IS NULL OR legal_entity ~ '^[A-Za-z0-9][A-Za-z0-9 .,()&/_+-]{0,119}$'),
  CONSTRAINT model_provider_registry_regions_ck CHECK (COALESCE(array_position(regions, NULL) IS NULL AND cardinality(regions) <= 16 AND array_to_string(regions, ',') ~ '^$|^[A-Za-z][A-Za-z0-9_-]{0,31}(,[A-Za-z][A-Za-z0-9_-]{0,31})*$', false)),
  CONSTRAINT model_provider_registry_dpa_ck CHECK (dpa_status IN ('NOT_VERIFIED', 'APPROVED', 'NOT_APPLICABLE')),
  CONSTRAINT model_provider_registry_transfer_ck CHECK (transfer_basis IN ('NOT_VERIFIED', 'NOT_DOCUMENTED', 'EU_PROCESSING', 'ADEQUACY', 'SCC', 'NOT_APPLICABLE')),
  CONSTRAINT model_provider_registry_training_ck CHECK (training_use IN ('NOT_VERIFIED', 'NONE', 'ALLOWED', 'NOT_APPLICABLE')),
  CONSTRAINT model_provider_registry_retention_ck CHECK (retention_terms ~ '^[A-Z0-9_]{1,40}$'),
  CONSTRAINT model_provider_registry_zdr_ck CHECK (zero_retention IN ('UNKNOWN', 'AVAILABLE', 'NOT_AVAILABLE')),
  CONSTRAINT model_provider_registry_class_ck CHECK (max_data_class IN ('S0', 'S1', 'S2', 'S3')),
  -- HF3 §7.1: S3 går ALDRI til en ekstern leverandør; registeret kan ikke engang påstå det.
  CONSTRAINT model_provider_registry_external_s3_ck CHECK (locality = 'local' OR max_data_class <> 'S3'),
  CONSTRAINT model_provider_registry_verification_ck CHECK (verification_status IN ('NOT_VERIFIED', 'VERIFIED', 'EXPIRED', 'REVOKED')),
  -- En «VERIFIED»-rad uten godkjenningstidspunkt, evidensreferanse og ansvarlig kan ikke finnes (NULL-sikker: hele uttrykket i COALESCE).
  CONSTRAINT model_provider_registry_verified_ck CHECK (COALESCE(verification_status <> 'VERIFIED' OR (verified_at IS NOT NULL AND evidence_ref IS NOT NULL AND verification_owner IS NOT NULL), false)),
  CONSTRAINT model_provider_registry_evidence_ck CHECK (evidence_ref IS NULL OR evidence_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'),
  CONSTRAINT model_provider_registry_owner_ck CHECK (verification_owner IS NULL OR verification_owner ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT model_provider_registry_hosts_ck CHECK (COALESCE(array_position(endpoint_hosts, NULL) IS NULL AND cardinality(endpoint_hosts) <= 8 AND array_to_string(endpoint_hosts, ',') ~ '^$|^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(,[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?)*$', false)),
  CONSTRAINT model_provider_registry_changed_by_ck CHECK (changed_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT model_provider_registry_reason_ck CHECK (change_reason ~ '^[a-z][a-z_]{1,39}$')
);

-- jarvis-class: subprocessors GLOBAL
CREATE TABLE subprocessors (
  subprocessor_id          text        NOT NULL,
  version                  integer     NOT NULL,
  -- NULL = en plattformtjeneste som ikke hører til en modelleverandør (f.eks. meldingstransport).
  provider_id              text,
  display_name             text        NOT NULL,
  role                     text        NOT NULL,
  processing_location      text        NOT NULL DEFAULT 'NOT_VERIFIED',
  transfer_review          text        NOT NULL DEFAULT 'NOT_VERIFIED',
  verification_status      text        NOT NULL DEFAULT 'NOT_VERIFIED',
  verified_at              timestamptz,
  verification_expires_at  timestamptz,
  verification_owner       text,
  evidence_ref             text,
  changed_by               text        NOT NULL,
  change_reason            text        NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (subprocessor_id, version),
  CONSTRAINT subprocessors_id_ck CHECK (subprocessor_id ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT subprocessors_version_ck CHECK (version >= 1),
  CONSTRAINT subprocessors_provider_ck CHECK (provider_id IS NULL OR provider_id ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT subprocessors_name_ck CHECK (display_name ~ '^[A-Za-z0-9][A-Za-z0-9 .,()/_+-]{0,79}$'),
  CONSTRAINT subprocessors_role_ck CHECK (role IN ('model_subprocessor', 'transcription', 'speech_synthesis', 'messaging', 'edge_network', 'infrastructure', 'other')),
  CONSTRAINT subprocessors_location_ck CHECK (processing_location ~ '^[A-Za-z][A-Za-z0-9_-]{0,39}$'),
  CONSTRAINT subprocessors_review_ck CHECK (transfer_review IN ('NOT_VERIFIED', 'REVIEWED', 'NOT_APPLICABLE')),
  CONSTRAINT subprocessors_verification_ck CHECK (verification_status IN ('NOT_VERIFIED', 'VERIFIED', 'EXPIRED', 'REVOKED')),
  CONSTRAINT subprocessors_verified_ck CHECK (COALESCE(verification_status <> 'VERIFIED' OR (verified_at IS NOT NULL AND evidence_ref IS NOT NULL AND verification_owner IS NOT NULL), false)),
  CONSTRAINT subprocessors_evidence_ck CHECK (evidence_ref IS NULL OR evidence_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'),
  CONSTRAINT subprocessors_owner_ck CHECK (verification_owner IS NULL OR verification_owner ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT subprocessors_changed_by_ck CHECK (changed_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT subprocessors_reason_ck CHECK (change_reason ~ '^[a-z][a-z_]{1,39}$')
);

-- Minste privilegium: ALT fjernes fra PUBLIC og fra appens/definer-rollene FØR lesingen gis (samme mønster som 174-176).
REVOKE ALL ON TABLE model_provider_registry FROM PUBLIC;
REVOKE ALL ON TABLE model_provider_registry FROM jarvis_app, jarvis_definer;
GRANT SELECT ON model_provider_registry TO jarvis_app;
REVOKE ALL ON TABLE subprocessors FROM PUBLIC;
REVOKE ALL ON TABLE subprocessors FROM jarvis_app, jarvis_definer;
GRANT SELECT ON subprocessors TO jarvis_app;

-- Versjonsrekkefølge: en ny rad MÅ ha nøyaktig neste versjon (ingen hull, ingen innsetting «bakover» som kan skygge en nyere rad), og tidsstempelet settes av databasen.
CREATE FUNCTION jarvis_model_provider_registry_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  latest integer;
BEGIN
  SELECT COALESCE(max(r.registry_version), 0) INTO latest FROM model_provider_registry r WHERE r.provider_id = NEW.provider_id AND r.service = NEW.service;
  IF NEW.registry_version <> latest + 1 THEN
    RAISE EXCEPTION 'model_provider_registry_version_not_next: %/%', NEW.provider_id, NEW.service USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER model_provider_registry_insert_guard
  BEFORE INSERT ON model_provider_registry
  FOR EACH ROW EXECUTE FUNCTION jarvis_model_provider_registry_insert_guard();

CREATE FUNCTION jarvis_subprocessors_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  latest integer;
BEGIN
  SELECT COALESCE(max(s.version), 0) INTO latest FROM subprocessors s WHERE s.subprocessor_id = NEW.subprocessor_id;
  IF NEW.version <> latest + 1 THEN
    RAISE EXCEPTION 'subprocessor_version_not_next: %', NEW.subprocessor_id USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER subprocessors_insert_guard
  BEFORE INSERT ON subprocessors
  FOR EACH ROW EXECUTE FUNCTION jarvis_subprocessors_insert_guard();

-- Append-only, også for admin og under `session_replication_role = replica` (ENABLE ALWAYS; samme mønster som 164/174-176).
CREATE FUNCTION jarvis_ai_registry_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER model_provider_registry_append_only
  BEFORE UPDATE OR DELETE ON model_provider_registry
  FOR EACH ROW EXECUTE FUNCTION jarvis_ai_registry_append_only();
CREATE TRIGGER model_provider_registry_no_truncate
  BEFORE TRUNCATE ON model_provider_registry
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_ai_registry_append_only();
ALTER TABLE model_provider_registry ENABLE ALWAYS TRIGGER model_provider_registry_append_only;
ALTER TABLE model_provider_registry ENABLE ALWAYS TRIGGER model_provider_registry_no_truncate;
CREATE TRIGGER subprocessors_append_only
  BEFORE UPDATE OR DELETE ON subprocessors
  FOR EACH ROW EXECUTE FUNCTION jarvis_ai_registry_append_only();
CREATE TRIGGER subprocessors_no_truncate
  BEFORE TRUNCATE ON subprocessors
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_ai_registry_append_only();
ALTER TABLE subprocessors ENABLE ALWAYS TRIGGER subprocessors_append_only;
ALTER TABLE subprocessors ENABLE ALWAYS TRIGGER subprocessors_no_truncate;
