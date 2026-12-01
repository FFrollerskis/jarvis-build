-- WP-MC5a (HF3 MC-5 del a, K3): REVISJON for plattformregisteret - hvem/hva/naar, ALDRI verdier. Egen PLATFORM-tabell (plattform-planets revisjonsdomene, HF3 ss 12.3), adskilt fra tenant-revisjonen `audit_events`
-- (som er tenant-eid og under RLS; platform-rollen har bevisst ingen tilgang dit, og tenant-runtime har ingen tilgang hit).
--
-- Append-only i databasen selv: UPDATE/DELETE/TRUNCATE avvises av trigger (ogsaa for en administrator), og platform-rollen har kun INSERT + SELECT. Alle kolonner er lukket vokabular eller smale monstre
-- (ingen fritekst, ingen JSON): en revisjonsrad kan ikke baere en verdi. Aktoer er merket (kind + id + kilde + valgfri task_id/session_id, regel 4); plattform-planet er ikke en tenant og har derfor ingen tenant_id.
--
-- REVISJON ER PAAKREVD VED KONSTRUKSJON: en utsatt constraint-trigger paa registeret krever at HVER innsetting/endring av en registerrad har en revisjonsrad for NOYAKTIG den versjonen i SAMME transaksjon
-- (ellers feiler COMMIT). Tjenestelaget skriver begge i en transaksjon; en direkte SQL-endring uten revisjon committer ikke.

-- jarvis-class: platform_secret_audit PLATFORM

CREATE TABLE platform_secret_audit (
  audit_id            text PRIMARY KEY DEFAULT gen_random_uuid()::text
    CONSTRAINT platform_secret_audit_id_ck CHECK (audit_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  at                  timestamptz NOT NULL DEFAULT now(),
  event_type          text NOT NULL
    CONSTRAINT platform_secret_audit_event_type_ck CHECK (event_type IN (
      'registered', 'updated', 'rotation_required', 'rotation_event_noted', 'rotated', 'migrated', 'legacy_removed', 'retired', 'used', 'use_denied', 'rotation_policy_changed')),
  -- NULL kun for hendelser som ikke gjelder en oppfoering (policyendring).
  platform_secret_id  text REFERENCES platform_secret_registry (platform_secret_id)
    CONSTRAINT platform_secret_audit_secret_id_ck CHECK (platform_secret_id ~ '^(dev|staging|prod|recovery)\.[a-z][a-z0-9-]{1,62}$'),
  from_status         text CONSTRAINT platform_secret_audit_from_status_ck CHECK (from_status IN ('active', 'not_migrated', 'rotation_due', 'retired')),
  to_status           text CONSTRAINT platform_secret_audit_to_status_ck CHECK (to_status IN ('active', 'not_migrated', 'rotation_due', 'retired')),
  -- Lukket kodeform (aarsak/avvisningskode), aldri fritekst.
  reason_code         text CONSTRAINT platform_secret_audit_reason_code_ck CHECK (reason_code ~ '^[a-z][a-z0-9_]{1,40}$'),
  -- Hvilke metadatafelt som ble endret (kun NAVN, aldri verdier).
  changed_fields      text[] NOT NULL DEFAULT '{}'
    CONSTRAINT platform_secret_audit_changed_fields_ck CHECK (changed_fields <@ ARRAY[
      'category', 'display_name', 'purpose', 'owner_role', 'storage', 'vault_path', 'vault_key', 'legacy_ref', 'legacy_removed_at', 'allowed_services', 'risk_class', 'rotation_policy',
      'max_age_days_override', 'break_glass_policy', 'status', 'rotation_due_reason', 'last_rotated_at', 'last_used_at', 'last_used_by_service', 'retired_at', 'max_age_days']::text[]),
  -- Registerets versjon ETTER endringen (kobler revisjonen til radens tilstand); NULL for policyendringer.
  registry_version    integer CONSTRAINT platform_secret_audit_registry_version_ck CHECK (registry_version >= 1),
  actor_kind          text NOT NULL CONSTRAINT platform_secret_audit_actor_kind_ck CHECK (actor_kind IN ('person', 'system', 'service')),
  actor_id            text NOT NULL CONSTRAINT platform_secret_audit_actor_id_ck CHECK (actor_id ~ '^[A-Za-z0-9_.-]{1,80}$'),
  source              text NOT NULL CONSTRAINT platform_secret_audit_source_ck CHECK (source ~ '^[a-z][a-z0-9_.-]{1,40}$'),
  -- Tjenesten som brukte/ble nektet (kun for used/use_denied).
  service             text CONSTRAINT platform_secret_audit_service_ck CHECK (service ~ '^[a-z][a-z0-9-]{1,40}$'),
  task_id             text CONSTRAINT platform_secret_audit_task_id_ck CHECK (task_id ~ '^[A-Za-z0-9_.:-]{1,100}$'),
  session_id          text CONSTRAINT platform_secret_audit_session_id_ck CHECK (session_id ~ '^[A-Za-z0-9_.:-]{1,100}$')
);
CREATE INDEX platform_secret_audit_secret_idx ON platform_secret_audit (platform_secret_id, at);
CREATE INDEX platform_secret_audit_version_idx ON platform_secret_audit (platform_secret_id, registry_version);

CREATE FUNCTION platform_secret_audit_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: platform_secret_audit tillater ikke %', TG_OP;
END;
$$;

CREATE TRIGGER platform_secret_audit_no_update_delete
  BEFORE UPDATE OR DELETE ON platform_secret_audit
  FOR EACH ROW EXECUTE FUNCTION platform_secret_audit_forbid_mutation();
CREATE TRIGGER platform_secret_audit_no_truncate
  BEFORE TRUNCATE ON platform_secret_audit
  FOR EACH STATEMENT EXECUTE FUNCTION platform_secret_audit_forbid_mutation();

-- Revisjon er paakrevd ved konstruksjon: hver registerrad-endring maa oeke versjonen med nøyaktig 1 og ha en revisjonsrad for den nye versjonen i samme transaksjon (kontrolleres ved COMMIT).
CREATE FUNCTION platform_secret_registry_require_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'platform_secret_registry_unaudited: % versjonen maa oeke med 1 (var %, ble %)', NEW.platform_secret_id, OLD.version, NEW.version USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM platform_secret_audit a WHERE a.platform_secret_id = NEW.platform_secret_id AND a.registry_version = NEW.version) THEN
    RAISE EXCEPTION 'platform_secret_registry_unaudited: % versjon % mangler revisjonsrad', NEW.platform_secret_id, NEW.version USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER platform_secret_registry_audit_required
  AFTER INSERT OR UPDATE ON platform_secret_registry
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION platform_secret_registry_require_audit();

REVOKE ALL ON TABLE platform_secret_audit FROM PUBLIC;
GRANT SELECT, INSERT ON platform_secret_audit TO jarvis_platform;
