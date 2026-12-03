-- WP-MC5a (HF3 MC-5 del a, K3): REVISJON for plattformregisteret - hvem/hva/naar, ALDRI verdier. Egen PLATFORM-tabell (plattform-planets revisjonsdomene, HF3 ss 12.3), adskilt fra tenant-revisjonen `audit_events`
-- (som er tenant-eid og under RLS; platform-rollen har bevisst ingen tilgang dit, og tenant-runtime har ingen tilgang hit).
--
-- Append-only i databasen selv: UPDATE/DELETE/TRUNCATE avvises av trigger (ogsaa for en administrator), og platform-rollen har kun INSERT + SELECT. Alle kolonner er lukket vokabular eller smale monstre
-- (ingen fritekst, ingen JSON): en revisjonsrad kan ikke baere en verdi. Aktoer er merket (kind + id + kilde + valgfri task_id/session_id, regel 4); plattform-planet er ikke en tenant og har derfor ingen tenant_id.
--
-- REVISJON ER PAAKREVD (eksistens- og transaksjonsbundet, fiks-runde 1, A-F1/A-L3): en utsatt constraint-trigger paa registeret krever at HVER innsetting/endring av en registerrad har en revisjonsrad for NOYAKTIG den
-- versjonen, av en passende hendelsestype, SATT INN I SAMME TRANSAKSJON (kontrollert paa radens `xmin`; et SAVEPOINT rundt revisjonsinnsettingen gir en annen xid og avvises). Funksjonene leser tabellen med fullt
-- kvalifisert navn og fast `search_path` (en TEMP-tabell med samme navn kan ikke skygge den), og en tilsvarende trigger gjelder endring av `platform_rotation_policy`. Tjenestelaget skriver begge i en transaksjon.
-- DET DETTE IKKE BEVISER: revisjonsradens INNHOLD (aktoer, tidspunkt `at`, felt) er ikke bundet til endringen. En plattform-rolle med SQL-tilgang kan sette inn en forfalsket eller baklengs-datert rad, og `at` er
-- tjenestelagets (injiserbare) klokke, ikke databasens. Tillitsnivaaet er det samme som for tenant-revisjonen `audit_events`: skrivbar for rollen som skriver, append-only mot sletting/endring. Ingen hash-kjede.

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
  reason_code         text CONSTRAINT platform_secret_audit_reason_code_ck CHECK (reason_code ~ '^[a-z][a-z0-9_]{1,40}$' AND reason_code !~ '[a-z0-9]{25,}'),
  -- Hvilke metadatafelt som ble endret (kun NAVN, aldri verdier).
  changed_fields      text[] NOT NULL DEFAULT '{}'
    CONSTRAINT platform_secret_audit_changed_fields_ck CHECK (changed_fields <@ ARRAY[
      'category', 'display_name', 'purpose', 'owner_role', 'storage', 'vault_path', 'vault_key', 'legacy_ref', 'legacy_removed_at', 'allowed_services', 'risk_class', 'rotation_policy',
      'max_age_days_override', 'break_glass_policy', 'status', 'rotation_due_reason', 'last_rotated_at', 'last_used_at', 'last_used_by_service', 'retired_at', 'max_age_days']::text[]),
  -- Registerets versjon ETTER endringen (kobler revisjonen til radens tilstand); NULL for policyendringer.
  registry_version    integer CONSTRAINT platform_secret_audit_registry_version_ck CHECK (registry_version >= 1),
  actor_kind          text NOT NULL CONSTRAINT platform_secret_audit_actor_kind_ck CHECK (actor_kind IN ('person', 'system', 'service')),
  -- Id-lignende kolonner har et radtak (fiks-runde 1, A-F2): ingen sammenhengende bokstav-/sifferrad over 24 tegn.
  actor_id            text NOT NULL CONSTRAINT platform_secret_audit_actor_id_ck CHECK (actor_id ~ '^[A-Za-z0-9_.-]{1,80}$' AND actor_id !~ '[A-Za-z0-9]{25,}'),
  source              text NOT NULL CONSTRAINT platform_secret_audit_source_ck CHECK (source ~ '^[a-z][a-z0-9_.-]{1,40}$' AND source !~ '[A-Za-z0-9]{25,}'),
  -- Tjenesten som brukte/ble nektet (kun for used/use_denied). Ikke det lukkede vokabularet: en NEKTET bruk kan komme fra en tjeneste utenfor det (f.eks. en tenant-tjeneste) og skal likevel kunne revideres.
  service             text CONSTRAINT platform_secret_audit_service_ck CHECK (service ~ '^[a-z][a-z0-9-]{1,40}$' AND service !~ '[A-Za-z0-9]{25,}'),
  task_id             text CONSTRAINT platform_secret_audit_task_id_ck CHECK (task_id ~ '^[A-Za-z0-9_.:-]{1,100}$' AND task_id !~ '[A-Za-z0-9]{25,}'),
  session_id          text CONSTRAINT platform_secret_audit_session_id_ck CHECK (session_id ~ '^[A-Za-z0-9_.:-]{1,100}$' AND session_id !~ '[A-Za-z0-9]{25,}')
);
CREATE INDEX platform_secret_audit_secret_idx ON platform_secret_audit (platform_secret_id, at);
CREATE INDEX platform_secret_audit_version_idx ON platform_secret_audit (platform_secret_id, registry_version);

-- Fast `search_path` med `pg_temp` SIST også her (WP-SHADOW1-regelen: hver NY trigger-/DEFINER-funksjon bærer låsen selv; migrasjon 290 sin løkke kjører ikke på nytt på en eksisterende database).
CREATE FUNCTION platform_secret_audit_forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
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

-- Revisjon er paakrevd: hver registerrad-endring maa oeke versjonen med noeyaktig 1 og ha en revisjonsrad for den nye versjonen, av en passende hendelsestype (innsetting = `registered`; endring = en endrende hendelse,
-- aldri `registered`/`use_denied`/`rotation_event_noted`/`rotation_policy_changed`), SATT INN I SAMME TRANSAKSJON (kontrolleres ved COMMIT).
-- Hendelsestypen er ogsaa BUNDET TIL STATUSOVERGANGEN (fiks-runde 2, A-N5): en `used`-rad kan ikke dekke en avvikling, en `updated`-rad ikke en statusendring, og en avviklet rad kan ikke endres i det hele tatt
-- (ingen hendelsestype tillater overgang fra `retired`). Tillatt: updated/used/legacy_removed = status uendret (used/legacy_removed kun for levende oppfoeringer); rotation_required = active|rotation_due -> rotation_due;
-- rotated = active|rotation_due -> active; migrated = not_migrated -> active; retired = hvilken som helst ikke-avviklet -> retired.
-- Fast `search_path` med `pg_temp` SIST og fullt kvalifisert tabellnavn (fiks-runde 1, A-F1): en TEMP-tabell med samme navn kan ikke skygge revisjonstabellen og lure kontrollen.
CREATE FUNCTION platform_secret_registry_require_audit() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  allowed text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    allowed := ARRAY['registered'];
  ELSE
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'platform_secret_registry_unaudited: % versjonen maa oeke med 1 (var %, ble %)', NEW.platform_secret_id, OLD.version, NEW.version USING ERRCODE = 'check_violation';
    END IF;
    -- Hendelsestype -> tillatt statusovergang (A-N5). En overgang uten hendelsestype gir en tom liste og avvises.
    allowed := CASE
      WHEN OLD.status = 'retired' THEN ARRAY[]::text[]
      WHEN NEW.status = 'retired' THEN ARRAY['retired']
      WHEN OLD.status = 'not_migrated' AND NEW.status = 'not_migrated' THEN ARRAY['updated']
      WHEN OLD.status = 'not_migrated' AND NEW.status = 'active' THEN ARRAY['migrated']
      WHEN OLD.status = 'active' AND NEW.status = 'active' THEN ARRAY['updated', 'used', 'legacy_removed', 'rotated']
      WHEN OLD.status = 'active' AND NEW.status = 'rotation_due' THEN ARRAY['rotation_required']
      WHEN OLD.status = 'rotation_due' AND NEW.status = 'rotation_due' THEN ARRAY['updated', 'used', 'legacy_removed', 'rotation_required']
      WHEN OLD.status = 'rotation_due' AND NEW.status = 'active' THEN ARRAY['rotated']
      ELSE ARRAY[]::text[]
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_secret_audit a
     WHERE a.platform_secret_id = NEW.platform_secret_id
       AND a.registry_version = NEW.version
       AND a.xmin = pg_catalog.pg_current_xact_id()::xid
       AND a.event_type = ANY (allowed)) THEN
    RAISE EXCEPTION 'platform_secret_registry_unaudited: % versjon % mangler revisjonsrad (av riktig type, i samme transaksjon)', NEW.platform_secret_id, NEW.version USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER platform_secret_registry_audit_required
  AFTER INSERT OR UPDATE ON platform_secret_registry
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION platform_secret_registry_require_audit();

-- Samme krav for rotasjonspolicyen (fiks-runde 1, A-L3): en endring av `max_age_days` krever en `rotation_policy_changed`-rad for klassen i samme transaksjon (administratorer kan fortsatt deaktivere triggere).
CREATE FUNCTION platform_rotation_policy_require_audit() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_secret_audit a
     WHERE a.event_type = 'rotation_policy_changed'
       AND a.reason_code = 'class_' || lower(NEW.risk_class)
       AND a.xmin = pg_catalog.pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'platform_rotation_policy_unaudited: klasse % mangler revisjonsrad (rotation_policy_changed, i samme transaksjon)', NEW.risk_class USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER platform_rotation_policy_audit_required
  AFTER UPDATE ON platform_rotation_policy
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.max_age_days IS DISTINCT FROM NEW.max_age_days)
  EXECUTE FUNCTION platform_rotation_policy_require_audit();

REVOKE ALL ON TABLE platform_secret_audit FROM PUBLIC;
-- Eksplisitt ogsaa fra appens roller (fiks-runde 1, A-L4; se 172).
REVOKE ALL ON TABLE platform_secret_audit FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT ON platform_secret_audit TO jarvis_platform;
