-- WP-JX6a (HF5 JX-6 del a): identitets- og oppdragsprofilen. EXPAND-ONLY (forover-only: kun ny tabell og funksjoner; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data).
-- Status: DORMANT. Tabellen brukes kun når `JARVIS_IDENTITY_PROFILE=on`.
--
-- HVA: `identity_profile_versions` er eierskrevet tekst om hvem Jarvis er (navn, rolle, oppdrag, verdier, arbeidsmåte), én versjon per rad. Profilen er DATA, aldri autoritet: ingen policy, tillatelse,
-- ruting, verktøyutvalg eller systemprompt leser den. Append-only: innhold endres aldri, en ny versjon (også en tilbakerulling) er en ny rad. Den eneste lovlige UPDATE-en er å deaktivere den aktive raden.
--
-- Klassifisering (MC8a): ORG_OWNED (tenant + memory space). RLS FORCE med en policy per kommando (tenant, med WITH CHECK ved skriving) og en RESTRICTIVE romregel; rommet er alltid `personal`.
-- Aktiv versjon: høyst én per tenant (delvis unik indeks) og minst én så lenge noen versjon finnes (utsatt kontroll ved deaktivering).
-- Rettigheter (minste privilegium): jarvis_app får SELECT/INSERT/DELETE og UPDATE kun av (active, deactivated_at). DELETE er nektet av trigger utenom en erasure-transaksjon
-- (`jarvis.erasure_in_progress = 'true'`, samme mønster som 190/220); TRUNCATE nektes. Vernet stopper utilsiktet og feilaktig sletting: en forbindelse med fri SQL kan selv sette GUC-en (dokumentert avgrensning).
--
-- Rollback: forover-only. Eldre kode ignorerer tabellen. Se docs/runbooks/WPJX6A_IDENTITY_PRESENCE.md.

-- jarvis-class: identity_profile_versions ORG_OWNED
CREATE TABLE identity_profile_versions (
  tenant_id             text        NOT NULL REFERENCES tenants (tenant_id),
  version               integer     NOT NULL,
  -- Forfatteren (eieren). Ingen fremmednøkkel: en slettet person skal aldri blokkeres av profilhistorikk; personsletting fjerner radene.
  person_id             text        NOT NULL,
  memory_space_id       text        NOT NULL,
  session_id            text        NOT NULL,
  task_id               text,
  source                text        NOT NULL,
  name                  text        NOT NULL,
  role_title            text        NOT NULL,
  mission               text        NOT NULL,
  values_text           text        NOT NULL DEFAULT '',
  working_style         text        NOT NULL DEFAULT '',
  previous_version      integer,
  restored_from_version integer,
  active                boolean     NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  deactivated_at        timestamptz,
  PRIMARY KEY (tenant_id, version),
  CONSTRAINT identity_profile_version_ck CHECK (version >= 1),
  CONSTRAINT identity_profile_person_ck CHECK (person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT identity_profile_space_ck CHECK (memory_space_id = 'personal'),
  CONSTRAINT identity_profile_session_ck CHECK (session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT identity_profile_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT identity_profile_source_ck CHECK (source IN ('owner_write', 'owner_rollback')),
  -- Lengdegrenser i tegn; navn og rolle er en linje, de lange feltene kan ha linjeskift. Kontrolltegn avvises (tjenesten avviser strengere, dette er databasens eget vern).
  CONSTRAINT identity_profile_name_ck CHECK (char_length(name) BETWEEN 1 AND 80 AND name ~ '\S' AND name !~ '[[:cntrl:]]'),
  CONSTRAINT identity_profile_role_ck CHECK (char_length(role_title) BETWEEN 1 AND 200 AND role_title ~ '\S' AND role_title !~ '[[:cntrl:]]'),
  CONSTRAINT identity_profile_mission_ck CHECK (char_length(mission) BETWEEN 1 AND 2000 AND mission ~ '\S' AND translate(mission, E'\n\r\t', '') !~ '[[:cntrl:]]'),
  CONSTRAINT identity_profile_values_ck CHECK (char_length(values_text) <= 2000 AND translate(values_text, E'\n\r\t', '') !~ '[[:cntrl:]]'),
  CONSTRAINT identity_profile_style_ck CHECK (char_length(working_style) <= 2000 AND translate(working_style, E'\n\r\t', '') !~ '[[:cntrl:]]'),
  CONSTRAINT identity_profile_previous_ck CHECK (previous_version IS NULL OR (previous_version >= 1 AND previous_version < version)),
  CONSTRAINT identity_profile_restored_ck CHECK (COALESCE(
    CASE WHEN source = 'owner_rollback' THEN restored_from_version >= 1 AND restored_from_version < version ELSE restored_from_version IS NULL END, false)),
  CONSTRAINT identity_profile_active_ck CHECK (active = (deactivated_at IS NULL))
);
CREATE UNIQUE INDEX identity_profile_one_active ON identity_profile_versions (tenant_id) WHERE active;

ALTER TABLE identity_profile_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_profile_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_profile_select ON identity_profile_versions FOR SELECT
  USING (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY identity_profile_insert ON identity_profile_versions FOR INSERT
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY identity_profile_update ON identity_profile_versions FOR UPDATE
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY identity_profile_delete ON identity_profile_versions FOR DELETE
  USING (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY identity_profile_space ON identity_profile_versions AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

REVOKE ALL ON TABLE identity_profile_versions FROM PUBLIC;
REVOKE ALL ON TABLE identity_profile_versions FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, DELETE ON identity_profile_versions TO jarvis_app;
GRANT UPDATE (active, deactivated_at) ON identity_profile_versions TO jarvis_app;

-- Append-only: den eneste lovlige endringen er at den aktive raden deaktiveres; alt annet innhold er uendret.
CREATE FUNCTION jarvis_identity_profile_update_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.active AND NOT NEW.active AND NEW.deactivated_at IS NOT NULL
     AND (pg_catalog.to_jsonb(NEW) - 'active' - 'deactivated_at') = (pg_catalog.to_jsonb(OLD) - 'active' - 'deactivated_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'identity_profile_change_forbidden: kun deaktivering av den aktive versjonen' USING ERRCODE = '23514';
END
$$;
CREATE FUNCTION jarvis_identity_profile_delete_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'identity_profile_delete_forbidden' USING ERRCODE = '23514';
END
$$;
CREATE FUNCTION jarvis_identity_profile_no_truncate() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'identity_profile_truncate_forbidden' USING ERRCODE = '23514';
END
$$;
-- En deaktivering må etterlate en aktiv versjon (kontrolleres ved commit, etter at den nye raden er satt inn).
CREATE FUNCTION jarvis_identity_profile_one_active() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.identity_profile_versions v WHERE v.tenant_id = OLD.tenant_id AND v.active) THEN
    RAISE EXCEPTION 'identity_profile_no_active_version' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER identity_profile_versions_update_guard BEFORE UPDATE ON identity_profile_versions
  FOR EACH ROW EXECUTE FUNCTION jarvis_identity_profile_update_guard();
CREATE TRIGGER identity_profile_versions_delete_guard BEFORE DELETE ON identity_profile_versions
  FOR EACH ROW EXECUTE FUNCTION jarvis_identity_profile_delete_guard();
CREATE TRIGGER identity_profile_versions_no_truncate BEFORE TRUNCATE ON identity_profile_versions
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_identity_profile_no_truncate();
CREATE CONSTRAINT TRIGGER identity_profile_versions_one_active_left AFTER UPDATE ON identity_profile_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_identity_profile_one_active();
ALTER TABLE identity_profile_versions ENABLE ALWAYS TRIGGER identity_profile_versions_update_guard;
ALTER TABLE identity_profile_versions ENABLE ALWAYS TRIGGER identity_profile_versions_delete_guard;
ALTER TABLE identity_profile_versions ENABLE ALWAYS TRIGGER identity_profile_versions_no_truncate;
ALTER TABLE identity_profile_versions ENABLE ALWAYS TRIGGER identity_profile_versions_one_active_left;
