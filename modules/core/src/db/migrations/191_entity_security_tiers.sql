-- WP-MCE1 (HF4 MC-Empire del a): SIKKERHETSNIVÅ PER VIRKSOMHET (T1-T4). DORMANT: ingen kode leser eller skriver tabellene uten JARVIS_EMPIRE=on (AV som standard). Forover-only: ingen DROP/RENAME/UPDATE av eksisterende data.
--
-- jarvis-class: entity_security_tiers ORG_OWNED
-- jarvis-class: entity_security_tier_events ORG_OWNED
--
-- MODELL: ÉN rad per virksomhet (tenant) med LAGRET nivå og det LEVENDE gulvet (deterministisk utledet av inventaret i empire-runtime-pakken over gulvalgebraen i empire-pakken). `tier_epoch` øker med nøyaktig 1 ved hver nivåendring og synker aldri.
-- Nivået senkes aldri automatisk: enhver senking (og eierens egen heving) krever en FORBRUKT klasse D-godkjenning (`empire_tier.set_tier`) og skrives med `assigned_by_kind = 'person'` og `approval_ref`. Historikken er append-only.
-- `organizations.security_tier` (Company Lock, migrasjon 167) er en annen, uavhengig kolonne og røres ikke her.
--
-- ÆRLIG AVGRENSNING: vaktene under er konsistenssperrer (siste skanse), ikke signaturverifisering: en kompromittert runtime med fri SQL kan skrive sin egen rad i `approvals`. Signatur, parametre og eierrolle kontrolleres av PolicyGateway.

-- Gulvårsakene er en LUKKET mengde (speiler FLOOR_REASON_CODES i empire-runtime-pakken; en test holder de to i takt). Høyst 32 (hele mengden), ingen NULL.
CREATE FUNCTION jarvis_empire_reasons_ok(p_codes text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(
    p_codes IS NOT NULL
    AND pg_catalog.cardinality(p_codes) <= 32
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.unnest(p_codes) AS e(x)
      WHERE e.x IS NULL OR e.x NOT IN (
        'resource:business_app', 'resource:production_system', 'resource:financial_read', 'resource:payment_write', 'resource:payroll_system', 'resource:security_admin',
        'resource:authority_plane', 'resource:security_constitution', 'resource:root_cloud_ownership', 'resource:recovery_root', 'resource:ownership_control',
        'data_class:public', 'data_class:internal', 'data_class:customer_data', 'data_class:employee_data', 'data_class:confidential_ip', 'data_class:financial_reporting',
        'data_class:legal_privileged', 'data_class:regulated_data', 'data_class:high_sensitivity', 'data_class:payroll_data', 'data_class:security_critical',
        'authority:A', 'authority:B', 'authority:C', 'authority:D',
        'regulatory:financial_regulated', 'regulatory:health_regulated', 'regulatory:special_category_personal_data', 'regulatory:classified_or_public_sector',
        'regulatory:critical_infrastructure', 'regulatory:regulated_other'
      )
    ),
    false)
$$;

CREATE TABLE entity_security_tiers (
  tenant_id          text        PRIMARY KEY REFERENCES tenants (tenant_id),
  tier               text        NOT NULL CHECK (tier IN ('T1', 'T2', 'T3', 'T4')),
  floor              text        NOT NULL CHECK (floor IN ('T1', 'T2', 'T3', 'T4')),
  floor_reasons      text[]      NOT NULL CHECK (jarvis_empire_reasons_ok(floor_reasons)),
  inventory_digest   text        NOT NULL CHECK (inventory_digest ~ '^[0-9a-f]{64}$'),
  tier_policy_digest text        NOT NULL CHECK (tier_policy_digest ~ '^[0-9a-f]{64}$'),
  tier_epoch         bigint      NOT NULL CHECK (tier_epoch >= 1),
  assigned_by_kind   text        NOT NULL CHECK (assigned_by_kind IN ('person', 'system')),
  assigned_by        text        NOT NULL CHECK (char_length(assigned_by) BETWEEN 1 AND 200),
  approval_ref       text        CHECK (approval_ref IS NULL OR char_length(approval_ref) BETWEEN 1 AND 200),
  source             text        NOT NULL CHECK (source IN ('api', 'cli', 'connection')),
  session_id         text        CHECK (session_id IS NULL OR char_length(session_id) <= 200),
  task_id            text        CHECK (task_id IS NULL OR char_length(task_id) <= 200),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- 'T1' < 'T2' < 'T3' < 'T4' som tekst: lagret nivå ligger aldri under det sist beregnede gulvet.
  CONSTRAINT entity_security_tiers_not_below_floor CHECK (tier >= floor),
  CONSTRAINT entity_security_tiers_approval_ck CHECK ((assigned_by_kind = 'person') = (approval_ref IS NOT NULL))
);

CREATE TABLE entity_security_tier_events (
  event_id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          text        NOT NULL REFERENCES tenants (tenant_id),
  kind               text        NOT NULL CHECK (kind IN ('assigned', 'forced_raise', 'floor_changed', 'owner_change')),
  from_tier          text        CHECK (from_tier IS NULL OR from_tier IN ('T1', 'T2', 'T3', 'T4')),
  to_tier            text        NOT NULL CHECK (to_tier IN ('T1', 'T2', 'T3', 'T4')),
  floor              text        NOT NULL CHECK (floor IN ('T1', 'T2', 'T3', 'T4')),
  floor_reasons      text[]      NOT NULL CHECK (jarvis_empire_reasons_ok(floor_reasons)),
  inventory_digest   text        NOT NULL CHECK (inventory_digest ~ '^[0-9a-f]{64}$'),
  tier_policy_digest text        NOT NULL CHECK (tier_policy_digest ~ '^[0-9a-f]{64}$'),
  tier_epoch         bigint      NOT NULL CHECK (tier_epoch >= 1),
  actor_kind         text        NOT NULL CHECK (actor_kind IN ('person', 'system')),
  actor              text        NOT NULL CHECK (char_length(actor) BETWEEN 1 AND 200),
  approval_ref       text        CHECK (approval_ref IS NULL OR char_length(approval_ref) BETWEEN 1 AND 200),
  source             text        NOT NULL CHECK (source IN ('api', 'cli', 'connection')),
  session_id         text        CHECK (session_id IS NULL OR char_length(session_id) <= 200),
  task_id            text        CHECK (task_id IS NULL OR char_length(task_id) <= 200),
  txid               bigint      NOT NULL DEFAULT txid_current(),
  occurred_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT entity_security_tier_events_from_ck CHECK ((kind = 'assigned') = (from_tier IS NULL)),
  CONSTRAINT entity_security_tier_events_approval_ck CHECK ((kind = 'owner_change') = (approval_ref IS NOT NULL) AND (kind = 'owner_change') = (actor_kind = 'person')),
  -- Én godkjenning gir høyst én eierendring per virksomhet (replay-vern i tillegg til engangs-ID-en i `approvals`).
  CONSTRAINT entity_security_tier_events_approval_once UNIQUE (tenant_id, approval_ref)
);
CREATE INDEX entity_security_tier_events_tenant_idx ON entity_security_tier_events (tenant_id, event_id);

-- Vakten på registeret. Gjelder ALLE roller ved oppdatering; innsettingsregelen (første tildeling) gjelder roller uten SUPERUSER/BYPASSRLS, så gjenoppretting fra sikkerhetskopi (admin) ikke brytes.
CREATE FUNCTION jarvis_empire_tier_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF (NEW.tier_epoch <> 1 OR NEW.assigned_by_kind <> 'system' OR NEW.tier <> NEW.floor)
       AND NOT COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false) THEN
      RAISE EXCEPTION 'empire_tier_first_assignment_invalid: %', NEW.tenant_id USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'empire_tier_tenant_immutable: %', OLD.tenant_id USING ERRCODE = '23514';
  END IF;
  IF NEW.tier_epoch < OLD.tier_epoch THEN
    RAISE EXCEPTION 'empire_tier_epoch_decrease: %', OLD.tenant_id USING ERRCODE = '23514';
  END IF;
  IF NEW.tier IS DISTINCT FROM OLD.tier THEN
    IF NEW.tier_epoch <> OLD.tier_epoch + 1 THEN
      RAISE EXCEPTION 'empire_tier_epoch_not_bumped: %', OLD.tenant_id USING ERRCODE = '23514';
    END IF;
    IF NEW.assigned_by_kind = 'system' AND NEW.tier < OLD.tier THEN
      RAISE EXCEPTION 'empire_tier_automatic_downgrade: %', OLD.tenant_id USING ERRCODE = '23514';
    END IF;
    IF NEW.assigned_by_kind = 'person' AND NOT EXISTS (
      SELECT 1 FROM approvals a WHERE a.tenant_id = NEW.tenant_id AND a.nonce = NEW.approval_ref AND a.tool_id = 'empire_tier' AND a.action = 'set_tier'
    ) THEN
      RAISE EXCEPTION 'empire_tier_approval_missing: %', OLD.tenant_id USING ERRCODE = '23514';
    END IF;
  ELSE
    -- Epoken følger nivået: uten en nivåendring kan den verken hoppe eller brukes til å blokkere en senere heving.
    IF NEW.tier_epoch <> OLD.tier_epoch THEN
      RAISE EXCEPTION 'empire_tier_epoch_without_change: %', OLD.tenant_id USING ERRCODE = '23514';
    END IF;
    IF (NEW.assigned_by_kind, NEW.assigned_by, NEW.approval_ref) IS DISTINCT FROM (OLD.assigned_by_kind, OLD.assigned_by, OLD.approval_ref) THEN
      -- Hvem som satte nivået kan ikke skrives om uten at nivået endres.
      RAISE EXCEPTION 'empire_tier_provenance_immutable: %', OLD.tenant_id USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER entity_security_tiers_guard
  BEFORE INSERT OR UPDATE ON entity_security_tiers
  FOR EACH ROW EXECUTE FUNCTION jarvis_empire_tier_guard();

-- Ingen DELETE utenom en erasure-transaksjon, og TRUNCATE aldri.
CREATE FUNCTION jarvis_empire_tier_no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'empire_tier_delete_forbidden: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER entity_security_tiers_no_delete
  BEFORE DELETE ON entity_security_tiers
  FOR EACH ROW EXECUTE FUNCTION jarvis_empire_tier_no_delete();
CREATE TRIGGER entity_security_tiers_no_truncate
  BEFORE TRUNCATE ON entity_security_tiers
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_empire_tier_no_delete();
ALTER TABLE entity_security_tiers ENABLE ALWAYS TRIGGER entity_security_tiers_no_delete;
ALTER TABLE entity_security_tiers ENABLE ALWAYS TRIGGER entity_security_tiers_no_truncate;

-- Enhver ny rad og enhver endring av nivå/epoke MÅ ha en hendelsesrad skrevet i SAMME transaksjon (utsatt til commit). Innsetting av admin (gjenoppretting) unntas. En endring tilskrevet en PERSON krever en `owner_change`-hendelse med SAMME
-- godkjennings-ID som raden (og en systemendring kan ikke bæres av en eierhendelse): siden hver godkjennings-ID kan stå i høyst én hendelse, kan en brukt godkjenning ikke legitimere en ny endring.
CREATE FUNCTION jarvis_empire_tier_requires_event() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' AND COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.tier IS NOT DISTINCT FROM OLD.tier AND NEW.tier_epoch IS NOT DISTINCT FROM OLD.tier_epoch THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM entity_security_tier_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.to_tier = NEW.tier AND e.tier_epoch = NEW.tier_epoch AND e.txid = txid_current()
       AND (e.kind = 'owner_change') = (NEW.assigned_by_kind = 'person') AND e.approval_ref IS NOT DISTINCT FROM NEW.approval_ref
  ) THEN
    RAISE EXCEPTION 'empire_tier_change_without_event: %', NEW.tenant_id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER entity_security_tiers_requires_event
  AFTER INSERT OR UPDATE ON entity_security_tiers DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION jarvis_empire_tier_requires_event();

-- Hendelsene: append-only for alle (også admin og under replica), og en hendelse må beskrive radens FAKTISKE tilstand (runtime). Tid og transaksjons-id settes av databasen.
CREATE FUNCTION jarvis_empire_tier_events_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER entity_security_tier_events_append_only
  BEFORE UPDATE OR DELETE ON entity_security_tier_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_empire_tier_events_append_only();
CREATE TRIGGER entity_security_tier_events_no_truncate
  BEFORE TRUNCATE ON entity_security_tier_events
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_empire_tier_events_append_only();
ALTER TABLE entity_security_tier_events ENABLE ALWAYS TRIGGER entity_security_tier_events_append_only;
ALTER TABLE entity_security_tier_events ENABLE ALWAYS TRIGGER entity_security_tier_events_no_truncate;

CREATE FUNCTION jarvis_empire_tier_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false) THEN
    RETURN NEW;
  END IF;
  -- En eierhendelse må i tillegg bære SAMME godkjennings-ID som raden: ellers kunne en eierendring diktes opp for en tilstand ingen har godkjent.
  IF NOT EXISTS (
    SELECT 1 FROM entity_security_tiers t WHERE t.tenant_id = NEW.tenant_id AND t.tier = NEW.to_tier AND t.tier_epoch = NEW.tier_epoch
       AND (NEW.kind <> 'owner_change' OR (t.assigned_by_kind = 'person' AND t.approval_ref = NEW.approval_ref))
  ) THEN
    RAISE EXCEPTION 'empire_tier_event_state_mismatch: %', NEW.tenant_id USING ERRCODE = '23514';
  END IF;
  NEW.occurred_at := clock_timestamp();
  NEW.txid := txid_current();
  RETURN NEW;
END
$$;
CREATE TRIGGER entity_security_tier_events_insert_guard
  BEFORE INSERT ON entity_security_tier_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_empire_tier_events_insert_guard();

ALTER TABLE entity_security_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_security_tiers FORCE ROW LEVEL SECURITY;
CREATE POLICY entity_security_tiers_tenant ON entity_security_tiers
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
ALTER TABLE entity_security_tier_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_security_tier_events FORCE ROW LEVEL SECURITY;
CREATE POLICY entity_security_tier_events_tenant ON entity_security_tier_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

-- Minste privilegium: ALT fjernes fra PUBLIC og app-/definer-rollene FØR det eksplisitte gis. Runtime kan lese, opprette og oppdatere registeret og lese/opprette hendelser; aldri slette eller tømme.
REVOKE ALL ON TABLE entity_security_tiers FROM PUBLIC;
REVOKE ALL ON TABLE entity_security_tiers FROM jarvis_app, jarvis_definer;
REVOKE ALL ON TABLE entity_security_tier_events FROM PUBLIC;
REVOKE ALL ON TABLE entity_security_tier_events FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, UPDATE ON entity_security_tiers TO jarvis_app;
GRANT SELECT, INSERT ON entity_security_tier_events TO jarvis_app;
REVOKE ALL ON FUNCTION jarvis_empire_reasons_ok(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jarvis_empire_reasons_ok(text[]) TO jarvis_app;
