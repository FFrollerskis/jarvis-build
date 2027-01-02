-- WP-MCE2 (HF4 MC-Empire del b): EMPIRE (eierens sammensetning av egne virksomheter), sammensetningshistorikken og ENGANGSposten for et navigasjonsbevis (grant). SOVENDE: ingen empire-kode leser eller skriver tabellene uten empire-flagget fra del a (den logiske sikkerhetskopien tar sammensetningen med uansett).
-- Forover-only: kun CREATE, ett additivt UNIQUE på session_grants og én additiv kolonne med egen trigger på organizations (Company Lock-nivåets revisjonsteller, nederst); ingen DROP/RENAME/UPDATE av eksisterende data.
--
-- jarvis-class: empires ORG_OWNED
-- jarvis-class: empire_entities ORG_OWNED
-- jarvis-class: empire_sessions ORG_OWNED
--
-- NAVN: `empire_sessions` er MC-E2 sitt grant-register (det eneste empire-navnet konstitusjonsvakten for parallelle identitetsmodeller tillater). Det er IKKE en sesjons- eller identitetsmodell: radene er engangsposter for et navigasjonsbevis og gir aldri tilgang.
--
-- MODELL: empiren bor i eierens HJEMTENANT (radene er synlige kun i den tenanten). Høyst én empire per (tenant, eier). Sammensetningen er historikkrader (aldri slettet, aldri gjenåpnet): hver innmelding/fjerning øker `composition_epoch` med nøyaktig 1 i SAMME transaksjon.
-- Ethvert tilbakekall (ett jti eller alle) øker den også, i samme transaksjon, så et grant som skrives samtidig, også etterfølgeren til et forbrukt grant, blir foreldet.
-- Et grant-kort (`jti`) er ENGANGSbeviset: forbrukes og tilbakekalles hver høyst én gang, alle andre felt er uforanderlige, levetiden er høyst 5 minutter (her i tillegg til kontrakten). Raden følger sesjonsgrantet (oppryddingen av utløpte sesjonsgrant sletter den); et ukjent `jti` nektes alltid.
--
-- AVGRENSNING: `entity_tenant_id` har bevisst INGEN fremmednøkkel til `tenants` (scope-FK-vakten krever tenant_id i alle nøkler mot en tabell med tenant_id-kolonne): eksistens, medlemskap og eierforhold kontrolleres av empire-tjenesten. Vaktene her er konsistenssperrer (siste skanse), ikke signaturverifisering.

-- Sammensatt nøkkel så et grant kun kan peke på et sesjonsgrant i SAMME tenant.
ALTER TABLE session_grants ADD CONSTRAINT session_grants_tenant_grant_uk UNIQUE (tenant_id, grant_id);

CREATE TABLE empires (
  empire_id         text        PRIMARY KEY CHECK (empire_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  tenant_id         text        NOT NULL REFERENCES tenants (tenant_id),
  person_id         text        NOT NULL,
  composition_epoch bigint      NOT NULL DEFAULT 0 CHECK (composition_epoch >= 0),
  source            text        NOT NULL CHECK (source IN ('api', 'cli')),
  session_id        text        CHECK (session_id IS NULL OR char_length(session_id) <= 200),
  task_id           text        CHECK (task_id IS NULL OR char_length(task_id) <= 200),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT empires_tenant_empire_uk UNIQUE (tenant_id, empire_id),
  CONSTRAINT empires_one_per_owner UNIQUE (tenant_id, person_id),
  CONSTRAINT empires_owner_fk FOREIGN KEY (person_id, tenant_id) REFERENCES person_tenants (person_id, tenant_id)
);

CREATE TABLE empire_entities (
  entry_id           text        PRIMARY KEY CHECK (entry_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  tenant_id          text        NOT NULL REFERENCES tenants (tenant_id),
  empire_id          text        NOT NULL,
  entity_tenant_id   text        NOT NULL CHECK (entity_tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  added_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  added_by           text        NOT NULL CHECK (char_length(added_by) BETWEEN 1 AND 200),
  source             text        NOT NULL CHECK (source IN ('api', 'cli')),
  session_id         text        CHECK (session_id IS NULL OR char_length(session_id) <= 200),
  task_id            text        CHECK (task_id IS NULL OR char_length(task_id) <= 200),
  removed_at         timestamptz,
  removed_by         text        CHECK (removed_by IS NULL OR char_length(removed_by) BETWEEN 1 AND 200),
  removed_session_id text        CHECK (removed_session_id IS NULL OR char_length(removed_session_id) <= 200),
  CONSTRAINT empire_entities_removal_ck CHECK ((removed_at IS NULL) = (removed_by IS NULL) AND (removed_session_id IS NULL OR removed_at IS NOT NULL)),
  CONSTRAINT empire_entities_empire_fk FOREIGN KEY (tenant_id, empire_id) REFERENCES empires (tenant_id, empire_id)
);
-- Høyst ÉN aktiv oppføring per virksomhet; en fjernet virksomhet kan meldes inn igjen som en NY rad.
CREATE UNIQUE INDEX empire_entities_active_uk ON empire_entities (tenant_id, empire_id, entity_tenant_id) WHERE removed_at IS NULL;
CREATE INDEX empire_entities_empire_idx ON empire_entities (tenant_id, empire_id, added_at);

CREATE TABLE empire_sessions (
  jti                    text        PRIMARY KEY CHECK (jti ~ '^[A-Za-z0-9_.:-]{16,128}$'),
  tenant_id              text        NOT NULL REFERENCES tenants (tenant_id),
  person_id              text        NOT NULL,
  empire_id              text        NOT NULL,
  session_grant_id       text        NOT NULL,
  device_id              text        NOT NULL,
  device_key_fingerprint text        NOT NULL CHECK (device_key_fingerprint ~ '^[0-9a-f]{64}$'),
  entity_set_hash        text        NOT NULL CHECK (entity_set_hash ~ '^[0-9a-f]{64}$'),
  -- T4 finnes ikke i et grant (aldri sammensatt).
  tier                   text        NOT NULL CHECK (tier IN ('T1', 'T2', 'T3')),
  membership_epoch       bigint      NOT NULL CHECK (membership_epoch >= 0),
  policy_epoch           bigint      NOT NULL CHECK (policy_epoch >= 0),
  tier_epoch             bigint      NOT NULL CHECK (tier_epoch >= 0),
  empire_epoch           bigint      NOT NULL CHECK (empire_epoch >= 0),
  source                 text        NOT NULL CHECK (source IN ('api', 'cli')),
  task_id                text        CHECK (task_id IS NULL OR char_length(task_id) <= 200),
  issued_at              timestamptz NOT NULL,
  expires_at             timestamptz NOT NULL,
  consumed_at            timestamptz,
  revoked_at             timestamptz,
  revoked_by             text        CHECK (revoked_by IS NULL OR char_length(revoked_by) BETWEEN 1 AND 200),
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT empire_sessions_ttl_ck CHECK (expires_at > issued_at AND expires_at - issued_at <= interval '5 minutes'),
  CONSTRAINT empire_sessions_revocation_ck CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT empire_sessions_owner_fk FOREIGN KEY (person_id, tenant_id) REFERENCES person_tenants (person_id, tenant_id),
  CONSTRAINT empire_sessions_empire_fk FOREIGN KEY (tenant_id, empire_id) REFERENCES empires (tenant_id, empire_id),
  CONSTRAINT empire_sessions_session_grant_fk FOREIGN KEY (tenant_id, session_grant_id) REFERENCES session_grants (tenant_id, grant_id) ON DELETE CASCADE,
  CONSTRAINT empire_sessions_device_fk FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, device_id) ON DELETE CASCADE
);
CREATE INDEX empire_sessions_session_grant_idx ON empire_sessions (tenant_id, session_grant_id);
CREATE INDEX empire_sessions_device_idx ON empire_sessions (tenant_id, device_id);

-- Empiren: identitet og proveniens er uforanderlig; epoken starter på 0 og kan kun øke med 1.
CREATE FUNCTION jarvis_empire_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.composition_epoch <> 0 THEN
      RAISE EXCEPTION 'empire_composition_epoch_initial_invalid: %', NEW.empire_id USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.empire_id, NEW.tenant_id, NEW.person_id, NEW.source, NEW.session_id, NEW.task_id, NEW.created_at)
     IS DISTINCT FROM (OLD.empire_id, OLD.tenant_id, OLD.person_id, OLD.source, OLD.session_id, OLD.task_id, OLD.created_at) THEN
    RAISE EXCEPTION 'empire_identity_immutable: %', OLD.empire_id USING ERRCODE = '23514';
  END IF;
  IF NEW.composition_epoch <> OLD.composition_epoch AND NEW.composition_epoch <> OLD.composition_epoch + 1 THEN
    RAISE EXCEPTION 'empire_composition_epoch_invalid: %', OLD.empire_id USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER empires_guard BEFORE INSERT OR UPDATE ON empires FOR EACH ROW EXECUTE FUNCTION jarvis_empire_guard();

-- Sammensetningen: kun innmelding og ÉN fjerning per rad.
CREATE FUNCTION jarvis_empire_entry_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.removed_at IS NOT NULL OR NEW.removed_by IS NOT NULL OR NEW.removed_session_id IS NOT NULL THEN
      RAISE EXCEPTION 'empire_entry_inserted_removed: %', NEW.entry_id USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.entry_id, NEW.tenant_id, NEW.empire_id, NEW.entity_tenant_id, NEW.added_at, NEW.added_by, NEW.source, NEW.session_id, NEW.task_id)
     IS DISTINCT FROM (OLD.entry_id, OLD.tenant_id, OLD.empire_id, OLD.entity_tenant_id, OLD.added_at, OLD.added_by, OLD.source, OLD.session_id, OLD.task_id) THEN
    RAISE EXCEPTION 'empire_entry_immutable: %', OLD.entry_id USING ERRCODE = '23514';
  END IF;
  IF OLD.removed_at IS NOT NULL THEN
    RAISE EXCEPTION 'empire_entry_already_removed: %', OLD.entry_id USING ERRCODE = '23514';
  END IF;
  IF NEW.removed_at IS NULL THEN
    RAISE EXCEPTION 'empire_entry_update_not_a_removal: %', OLD.entry_id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER empire_entities_guard BEFORE INSERT OR UPDATE ON empire_entities FOR EACH ROW EXECUTE FUNCTION jarvis_empire_entry_guard();

-- Epoken øker i SAMME transaksjon som sammensetningen endres. Uten en synlig empire-rad (feil tenantkontekst) nektes hele endringen.
CREATE FUNCTION jarvis_empire_entry_bump() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE empires SET composition_epoch = composition_epoch + 1 WHERE tenant_id = NEW.tenant_id AND empire_id = NEW.empire_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'empire_composition_bump_failed: %', NEW.empire_id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER empire_entities_bump AFTER INSERT OR UPDATE ON empire_entities FOR EACH ROW EXECUTE FUNCTION jarvis_empire_entry_bump();

-- Ingen DELETE utenom en erasure-transaksjon, og TRUNCATE aldri.
CREATE FUNCTION jarvis_empire_no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'empire_delete_forbidden: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER empires_no_delete BEFORE DELETE ON empires FOR EACH ROW EXECUTE FUNCTION jarvis_empire_no_delete();
CREATE TRIGGER empires_no_truncate BEFORE TRUNCATE ON empires FOR EACH STATEMENT EXECUTE FUNCTION jarvis_empire_no_delete();
CREATE TRIGGER empire_entities_no_delete BEFORE DELETE ON empire_entities FOR EACH ROW EXECUTE FUNCTION jarvis_empire_no_delete();
CREATE TRIGGER empire_entities_no_truncate BEFORE TRUNCATE ON empire_entities FOR EACH STATEMENT EXECUTE FUNCTION jarvis_empire_no_delete();
ALTER TABLE empires ENABLE ALWAYS TRIGGER empires_no_delete;
ALTER TABLE empires ENABLE ALWAYS TRIGGER empires_no_truncate;
ALTER TABLE empire_entities ENABLE ALWAYS TRIGGER empire_entities_no_delete;
ALTER TABLE empire_entities ENABLE ALWAYS TRIGGER empire_entities_no_truncate;

-- Grant-posten: kun forbruk og tilbakekall, hver én gang. Et tilbakekalt grant kan aldri forbrukes.
CREATE FUNCTION jarvis_empire_session_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.consumed_at IS NOT NULL OR NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION 'empire_session_inserted_used: %', NEW.jti USING ERRCODE = '23514';
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  IF (NEW.jti, NEW.tenant_id, NEW.person_id, NEW.empire_id, NEW.session_grant_id, NEW.device_id, NEW.device_key_fingerprint, NEW.entity_set_hash, NEW.tier,
      NEW.membership_epoch, NEW.policy_epoch, NEW.tier_epoch, NEW.empire_epoch, NEW.source, NEW.task_id, NEW.issued_at, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.jti, OLD.tenant_id, OLD.person_id, OLD.empire_id, OLD.session_grant_id, OLD.device_id, OLD.device_key_fingerprint, OLD.entity_set_hash, OLD.tier,
      OLD.membership_epoch, OLD.policy_epoch, OLD.tier_epoch, OLD.empire_epoch, OLD.source, OLD.task_id, OLD.issued_at, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'empire_session_immutable: %', OLD.jti USING ERRCODE = '23514';
  END IF;
  IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
    RAISE EXCEPTION 'empire_session_consumption_immutable: %', OLD.jti USING ERRCODE = '23514';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at, NEW.revoked_by) IS DISTINCT FROM (OLD.revoked_at, OLD.revoked_by) THEN
    RAISE EXCEPTION 'empire_session_revocation_immutable: %', OLD.jti USING ERRCODE = '23514';
  END IF;
  IF OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL AND (OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'empire_session_revoked: %', OLD.jti USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER empire_sessions_guard BEFORE INSERT OR UPDATE ON empire_sessions FOR EACH ROW EXECUTE FUNCTION jarvis_empire_session_guard();

ALTER TABLE empires ENABLE ROW LEVEL SECURITY;
ALTER TABLE empires FORCE ROW LEVEL SECURITY;
CREATE POLICY empires_tenant ON empires
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
ALTER TABLE empire_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE empire_entities FORCE ROW LEVEL SECURITY;
CREATE POLICY empire_entities_tenant ON empire_entities
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
ALTER TABLE empire_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE empire_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY empire_sessions_tenant ON empire_sessions
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

-- Minste privilegium: ALT fjernes fra PUBLIC og app-/definer-rollene FØR det eksplisitte gis. Runtime kan lese og opprette; oppdatere kun de navngitte kolonnene; aldri slette eller tømme.
REVOKE ALL ON TABLE empires FROM PUBLIC;
REVOKE ALL ON TABLE empires FROM jarvis_app, jarvis_definer;
REVOKE ALL ON TABLE empire_entities FROM PUBLIC;
REVOKE ALL ON TABLE empire_entities FROM jarvis_app, jarvis_definer;
REVOKE ALL ON TABLE empire_sessions FROM PUBLIC;
REVOKE ALL ON TABLE empire_sessions FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT ON empires TO jarvis_app;
GRANT UPDATE (composition_epoch) ON empires TO jarvis_app;
GRANT SELECT, INSERT ON empire_entities TO jarvis_app;
GRANT UPDATE (removed_at, removed_by, removed_session_id) ON empire_entities TO jarvis_app;
GRANT SELECT, INSERT ON empire_sessions TO jarvis_app;
GRANT UPDATE (consumed_at, revoked_at, revoked_by) ON empire_sessions TO jarvis_app;

-- Company Lock-nivået (`organizations.security_tier`) inngår i navigasjonsbevisets policyepoke: en endret verdi gjør utstedte bevis foreldet. Telleren er MONOTON og databasens egen (kun denne triggeren øker den; en direkte skriving avvises, som
-- `person_tenants.membership_epoch`), så A -> B -> A aldri gjør et gammelt bevis gyldig igjen. Ingen ny rettighet: runtime har fortsatt kun SELECT, INSERT på organizations. Står sist, så ALTER-låsen på organizations holdes kortest mulig.
ALTER TABLE organizations ADD COLUMN security_tier_revision bigint NOT NULL DEFAULT 0;

CREATE FUNCTION jarvis_empire_org_tier_revision() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.security_tier_revision IS DISTINCT FROM OLD.security_tier_revision THEN
    RAISE EXCEPTION 'security_tier_revision_not_writable: %', OLD.tenant_id USING ERRCODE = '23514';
  END IF;
  IF NEW.security_tier IS DISTINCT FROM OLD.security_tier THEN
    NEW.security_tier_revision := OLD.security_tier_revision + 1;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER organizations_security_tier_revision BEFORE UPDATE ON organizations FOR EACH ROW EXECUTE FUNCTION jarvis_empire_org_tier_revision();
