-- WP-DX3a (HF6 DX-3): diagnoseindeks som PROJEKSJON over hendelsesdomenet - feilfingeravtrykk, treff og hendelseskanter. Expand-only: tre nye tabeller, ingen endring i noen hendelsestabell,
-- ingen ny hendelseslagring og ingen fritekstkolonne. Skrives kun av den interne prosjektoren (modules/diagnostics) bak JARVIS_DIAGNOSTIC_INDEX_ENABLED (AV). Alt er AVLEDET av hendelsene og
-- slettes med minneområdet: treff og kanter kaskaderer fra hendelsen, avtrykkene slettes av sletteplanen etter hendelsene. Ingen rad her kan være VERIFIED. Alt er scopet per (tenant, minneområde).

-- Ett avtrykk per (tenant, minneområde, signaturversjon, signatur). Trekkene er lukkede koder og begrensede referanser fra PERSISTERTE rader, aldri fritekst eller loggutdrag.
-- jarvis-class: fault_fingerprints ORG_OWNED
CREATE TABLE fault_fingerprints (
  fingerprint_id     text PRIMARY KEY CHECK (fingerprint_id ~ '^flt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  tenant_id          text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id    text NOT NULL DEFAULT 'business' CHECK (memory_space_id IN ('personal','business','project','health','home','guest','shared')),
  signature_version  integer NOT NULL CHECK (signature_version >= 1),
  signature_hash     text NOT NULL CHECK (signature_hash ~ '^[0-9a-f]{64}$'),
  source_kind        text NOT NULL CHECK (source_kind IN ('manual', 'watchdog', 'scheduler', 'deployment', 'sentry', 'slo', 'provider', 'infra_execution')),
  subject_ref        text NOT NULL CHECK (char_length(subject_ref) BETWEEN 1 AND 200 AND subject_ref ~ '^[A-Za-z0-9._:/@#+-]+$' AND subject_ref !~ '[A-Za-z0-9]{25,}'),
  failure_class      text NOT NULL CHECK (failure_class IN ('scheduler_job', 'health_check', 'slo_breach', 'deployment_failed', 'application_error', 'infra_failed', 'infra_partial', 'infra_unknown')),
  component_id       text NOT NULL CHECK (char_length(component_id) <= 64 AND component_id ~ '^[a-z][a-z0-9]*([.][a-z][a-z0-9]*(-[a-z0-9]+)*)+$' AND component_id !~ '[A-Za-z0-9]{25,}'),
  error_code         text CHECK (error_code IS NULL OR (char_length(error_code) <= 100 AND error_code ~ '^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*[.][A-Z][A-Z0-9]*(_[A-Z0-9]+)*$' AND error_code !~ '[A-Za-z0-9]{25,}')),
  dependency         text CHECK (dependency IS NULL OR (dependency ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$' AND dependency !~ '[A-Za-z0-9]{25,}')),
  -- Kontekst som IKKE inngår i signaturen (bl.a. bygg-referanse): lukkede nøkler, hvert blad en begrenset streng, aldri nøsting.
  features           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(features) = 'object'
    AND (features - ARRAY['tool_id', 'action', 'outcome', 'build_ref', 'deploy_source', 'provider']::text[]) = '{}'::jsonb
    AND NOT jsonb_path_exists(features, 'strict $.* ? (@.type() != "string")')
    AND NOT jsonb_path_exists(features, 'strict $.* ? (!(@ like_regex "^[A-Za-z0-9_.:@/+-]{1,100}$") || @ like_regex "[A-Za-z0-9]{25,}")')
    AND octet_length(features::text) <= 600
  ),
  -- HENDELSESTID (`incidents.opened_at` for den eldste og den nyeste hendelsen med avtrykket), satt av prosjektoren; ikke når hendelsen ble projisert.
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz NOT NULL DEFAULT now(),
  occurrence_count   integer NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  UNIQUE (tenant_id, memory_space_id, signature_version, signature_hash)
);

-- Treffraden: én per (hendelse, signaturversjon), også når trekkene er for få (`insufficient_features`, uten avtrykk) slik at prosjektoren ikke vurderer samme hendelse på nytt.
-- jarvis-class: incident_fingerprint_matches ORG_OWNED
CREATE TABLE incident_fingerprint_matches (
  tenant_id          text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id    text NOT NULL DEFAULT 'business' CHECK (memory_space_id IN ('personal','business','project','health','home','guest','shared')),
  incident_id        text NOT NULL REFERENCES incidents (incident_id) ON DELETE CASCADE,
  signature_version  integer NOT NULL CHECK (signature_version >= 1),
  outcome            text NOT NULL CHECK (outcome IN ('matched', 'insufficient_features')),
  fingerprint_id     text REFERENCES fault_fingerprints (fingerprint_id) ON DELETE CASCADE,
  matched_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (incident_id, signature_version),
  CHECK ((outcome = 'matched') = (fingerprint_id IS NOT NULL))
);
CREATE INDEX incident_fingerprint_matches_fingerprint_idx ON incident_fingerprint_matches (tenant_id, fingerprint_id, incident_id);
-- Komposittnøkler (tenant_id, id): et treff kan aldri peke på en annen tenants hendelse eller avtrykk (jf. 078-081). Minneområdet sjekkes av triggeren under.
SELECT jarvis_scope_fk('incident_fingerprint_matches', 'incident_id', 'incidents', 'incident_id');
SELECT jarvis_scope_fk('incident_fingerprint_matches', 'fingerprint_id', 'fault_fingerprints', 'fingerprint_id');

-- Hendelseskanter. `causal_parent`/`triggered_by` finnes i vokabularet, men utledes ikke ennå (krever årsaks-id-er). En korrelasjon er aldri bevis: `truth` kan bare være UNVERIFIED/PROVISIONAL.
-- jarvis-class: incident_edges ORG_OWNED
CREATE TABLE incident_edges (
  tenant_id          text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id    text NOT NULL DEFAULT 'business' CHECK (memory_space_id IN ('personal','business','project','health','home','guest','shared')),
  from_incident_id   text NOT NULL REFERENCES incidents (incident_id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('causal_parent', 'triggered_by', 'retry_of', 'deployed_after', 'depends_on', 'repaired_by', 'recurred_as')),
  to_kind            text NOT NULL CHECK (to_kind IN ('incident', 'deployment', 'infra_execution', 'repair_task', 'fingerprint', 'component')),
  to_ref             text NOT NULL CHECK (char_length(to_ref) <= 200 AND to_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:@/#+-]*$' AND to_ref !~ '[A-Za-z0-9]{25,}'),
  to_incident_id     text REFERENCES incidents (incident_id) ON DELETE CASCADE,
  basis              text NOT NULL CHECK (basis IN ('fk_reference', 'time_window_correlation', 'same_fingerprint', 'same_dependency')),
  truth              text NOT NULL CHECK (truth IN ('UNVERIFIED', 'PROVISIONAL')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, from_incident_id, kind, to_kind, to_ref),
  CHECK ((to_kind = 'incident') = (to_incident_id IS NOT NULL)),
  CHECK (to_incident_id IS NULL OR (to_incident_id = to_ref AND to_incident_id <> from_incident_id))
);
CREATE INDEX incident_edges_target_idx ON incident_edges (tenant_id, to_incident_id) WHERE to_incident_id IS NOT NULL;
SELECT jarvis_scope_fk('incident_edges', 'from_incident_id', 'incidents', 'incident_id');
SELECT jarvis_scope_fk('incident_edges', 'to_incident_id', 'incidents', 'incident_id');

-- Retningen voktes av databasen: telleren kan ikke minske, først-sett kan aldri flyttes senere og sist-sett aldri tidligere (kjøretidsrollen kan uansett kun endre disse tre kolonnene, se GRANT under).
CREATE FUNCTION fault_fingerprints_guard_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.occurrence_count < OLD.occurrence_count THEN
    RAISE EXCEPTION 'fault_fingerprints_count_decrease' USING ERRCODE = '23514';
  END IF;
  IF NEW.first_seen_at > OLD.first_seen_at OR NEW.last_seen_at < OLD.last_seen_at THEN
    RAISE EXCEPTION 'fault_fingerprints_seen_window_narrowed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fault_fingerprints_guard_update_trg BEFORE UPDATE ON fault_fingerprints FOR EACH ROW EXECUTE FUNCTION fault_fingerprints_guard_update();

-- Treff og kanter må ha SAMME tenant og minneområde som foreldrehendelsen(e) og avtrykket: fremmednøkkelen alene sammenligner kun tenant.
CREATE FUNCTION incident_fingerprint_matches_scope() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM incidents i WHERE i.incident_id = NEW.incident_id AND i.tenant_id = NEW.tenant_id AND i.memory_space_id = NEW.memory_space_id) THEN
    RAISE EXCEPTION 'diagnostic_scope_mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.fingerprint_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM fault_fingerprints f WHERE f.fingerprint_id = NEW.fingerprint_id AND f.tenant_id = NEW.tenant_id AND f.memory_space_id = NEW.memory_space_id
  ) THEN
    RAISE EXCEPTION 'diagnostic_scope_mismatch' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.matched_at := now();
  ELSE
    NEW.matched_at := OLD.matched_at;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER incident_fingerprint_matches_scope_trg BEFORE INSERT OR UPDATE ON incident_fingerprint_matches FOR EACH ROW EXECUTE FUNCTION incident_fingerprint_matches_scope();

CREATE FUNCTION incident_edges_scope() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM incidents i WHERE i.incident_id = NEW.from_incident_id AND i.tenant_id = NEW.tenant_id AND i.memory_space_id = NEW.memory_space_id) THEN
    RAISE EXCEPTION 'diagnostic_scope_mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.to_incident_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM incidents i WHERE i.incident_id = NEW.to_incident_id AND i.tenant_id = NEW.tenant_id AND i.memory_space_id = NEW.memory_space_id
  ) THEN
    RAISE EXCEPTION 'diagnostic_scope_mismatch' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
  ELSE
    NEW.created_at := OLD.created_at;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER incident_edges_scope_trg BEFORE INSERT OR UPDATE ON incident_edges FOR EACH ROW EXECUTE FUNCTION incident_edges_scope();

-- Append-only som incident_transitions (096): en treff-/kantrad forsvinner kun sammen med hendelsen (erasure-kaskaden; forelderen er da allerede slettet). Direkte DELETE avvises,
-- og derfor kan heller ikke et avtrykk med treff på en levende hendelse slettes (kaskaden fra avtrykket treffer samme vakt).
CREATE FUNCTION incident_fingerprint_matches_guard_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM incidents i WHERE i.tenant_id = OLD.tenant_id AND i.incident_id = OLD.incident_id) THEN
    RAISE EXCEPTION 'incident_fingerprint_matches_append_only' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER incident_fingerprint_matches_guard_delete_trg BEFORE DELETE ON incident_fingerprint_matches FOR EACH ROW EXECUTE FUNCTION incident_fingerprint_matches_guard_delete();

-- En kant har to foreldre (`recurred_as`): kaskaden fra hvilken som helst av dem er lov, direkte sletting mens begge finnes er ikke.
CREATE FUNCTION incident_edges_guard_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM incidents i WHERE i.tenant_id = OLD.tenant_id AND i.incident_id = OLD.from_incident_id)
     AND (OLD.to_incident_id IS NULL OR EXISTS (SELECT 1 FROM incidents i WHERE i.tenant_id = OLD.tenant_id AND i.incident_id = OLD.to_incident_id)) THEN
    RAISE EXCEPTION 'incident_edges_append_only' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER incident_edges_guard_delete_trg BEFORE DELETE ON incident_edges FOR EACH ROW EXECUTE FUNCTION incident_edges_guard_delete();

-- Minste rettigheter: ingen UPDATE på treff/kanter; på avtrykk kun teller, først-sett og sist-sett. DELETE trengs for Q-20-erasure (kaskaden krever DELETE på barnetabellene).
GRANT SELECT, INSERT, DELETE ON fault_fingerprints TO jarvis_app;
GRANT UPDATE (first_seen_at, last_seen_at, occurrence_count) ON fault_fingerprints TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON incident_fingerprint_matches TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON incident_edges TO jarvis_app;

ALTER TABLE fault_fingerprints ENABLE ROW LEVEL SECURITY;
ALTER TABLE fault_fingerprints FORCE ROW LEVEL SECURITY;
CREATE POLICY fault_fingerprints_tenant ON fault_fingerprints
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY fault_fingerprints_space ON fault_fingerprints AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE incident_fingerprint_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_fingerprint_matches FORCE ROW LEVEL SECURITY;
CREATE POLICY incident_fingerprint_matches_tenant ON incident_fingerprint_matches
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY incident_fingerprint_matches_space ON incident_fingerprint_matches AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE incident_edges ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_edges FORCE ROW LEVEL SECURITY;
CREATE POLICY incident_edges_tenant ON incident_edges
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY incident_edges_space ON incident_edges AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));
