-- WP-MC6a (HF3 MC-6 del a, D-MC-18, §13.3, D-497): PROVIDER-VERIFISERING PER ORGANISASJON. EXPAND-ONLY (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data). Flagget `JARVIS_MC_CONNECTIONS` (off/observe/enforce) styrer hva KODEN gjør med tabellene;
-- databasevaktene under gjelder alltid.
--
-- HVA: `provider_verifications` er organisasjonens livssyklus for å godkjenne en ekstern provider (juridisk og teknisk) FØR persondata (S2/S3) går dit: en rad per (tenant, provider, art) med status (not_started, pending, passed, failed, expired, waived), en
-- ugjennomsiktig evidensreferanse (id til et dokument/en sak; aldri innholdet), settet av funksjoner verifiseringen sperrer (`blocks`, lukket liste: D-MC-18 «blokkerer bare relevante»), når den ble godkjent og når den utløper. Starter ved organisasjonens opprettelse
-- (idempotent seeding-funksjon i koden), og kjøres på nytt ved endring av provider/region/datakasse/vilkår (`passed|failed|expired|waived -> pending`). `provider_verification_events` er den append-only historikken. INGEN verdi finnes i noen kolonne.
-- Dette er kun skjema + tjeneste + evaluator (K6): ModelGateway/AI-egress-politikk og leverandørregisteret er MC6b. Evaluatoren (`providerVerificationBlocks` i contracts) er ren og leses av gatewayen kun i `enforce` for ai_provider- og delegated_user-tilkoblinger med persondata.
-- D-64: statusene og reglene er JARVIS_CANONICAL; selve de juridiske faktaene (DPA, region, overføringsgrunnlag) er EXTERNAL fra eier/jus og registreres kun som referanse.
--
-- Klassifisering (MC8a): begge ORG_OWNED (tenant-eid, RLS FORCE med WITH CHECK). Rettigheter (minste privilegium): runtime-rollen har KUN SELECT på begge; seeding, statusendring og re-kjøring er en admin-/CLI-handling (`ops/nas/connections.sh provider-*`).
-- Ingen SECURITY DEFINER; HVER ny funksjon har `SET search_path = pg_catalog, public, pg_temp` i sin EGEN definisjon (WP-SHADOW1).
--
-- Rollback: forover-only. Tabellene kan stå urørt: eldre kode ignorerer dem, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC6A_CONNECTIONS.md.

-- jarvis-class: provider_verifications ORG_OWNED
CREATE TABLE provider_verifications (
  verification_id   text        NOT NULL,
  tenant_id         text        NOT NULL REFERENCES tenants (tenant_id),
  provider          text        NOT NULL,
  kind              text        NOT NULL,
  status            text        NOT NULL DEFAULT 'not_started',
  -- Ugjennomsiktig referanse til evidensen (dokument-/sak-id), aldri innholdet.
  evidence_ref      text,
  -- Funksjonene denne verifiseringen sperrer så lenge den ikke er godkjent (lukket liste; 1-2 unike). Uforanderlig etter seeding.
  blocks            text[]      NOT NULL,
  verified_at       timestamptz,
  expires_at        timestamptz,
  created_by        text        NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  status_changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (verification_id),
  UNIQUE (tenant_id, verification_id),
  UNIQUE (tenant_id, provider, kind),
  CONSTRAINT provider_verifications_id_ck CHECK (verification_id ~ '^pver_[a-z2-7]{26}$'),
  CONSTRAINT provider_verifications_provider_ck CHECK (provider ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT provider_verifications_kind_ck CHECK (kind IN ('legal', 'technical')),
  CONSTRAINT provider_verifications_status_ck CHECK (status IN ('not_started', 'pending', 'passed', 'failed', 'expired', 'waived')),
  CONSTRAINT provider_verifications_evidence_ck CHECK (evidence_ref IS NULL OR evidence_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'),
  CONSTRAINT provider_verifications_created_by_ck CHECK (created_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  -- NULL-sikre CHECK-er (en CHECK består ved NULL): hvert uttrykk over en nullbar kolonne eller en matrise er pakket i COALESCE, så en manglende verdi er FALSE.
  CONSTRAINT provider_verifications_blocks_ck CHECK (
    COALESCE(cardinality(blocks) BETWEEN 1 AND 2, false)
    AND COALESCE(blocks <@ ARRAY['ai_data_egress', 'delegated_person_data']::text[], false)
    AND COALESCE(array_position(blocks, NULL) IS NULL, false)
    AND COALESCE(cardinality(blocks) = 1 OR blocks[1] <> blocks[2], false)
  ),
  -- Tidsstemplene og evidensen hører til statusen: not_started har ingen av dem; pending/failed har hverken godkjenningstid eller frist; passed/waived har godkjenningstid OG evidens (fritaket er eierens beslutning, med referanse); expired har godkjenningstid.
  CONSTRAINT provider_verifications_state_ck CHECK (COALESCE(
    CASE status
      WHEN 'not_started' THEN verified_at IS NULL AND expires_at IS NULL AND evidence_ref IS NULL
      WHEN 'pending' THEN verified_at IS NULL AND expires_at IS NULL
      WHEN 'failed' THEN verified_at IS NULL AND expires_at IS NULL
      WHEN 'passed' THEN verified_at IS NOT NULL AND evidence_ref IS NOT NULL
      WHEN 'waived' THEN verified_at IS NOT NULL AND evidence_ref IS NOT NULL
      WHEN 'expired' THEN verified_at IS NOT NULL
      ELSE false
    END, false))
);
CREATE INDEX provider_verifications_tenant_provider_idx ON provider_verifications (tenant_id, provider);

ALTER TABLE provider_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_verifications FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_verifications_tenant ON provider_verifications
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime-rollen: KUN lesing (gatewayen evaluerer). Drift-vern (samme mønster som 174/175): ALT fjernes fra PUBLIC og fra appens/definer-rollene FØR lesingen gis.
REVOKE ALL ON TABLE provider_verifications FROM PUBLIC;
REVOKE ALL ON TABLE provider_verifications FROM jarvis_app, jarvis_definer;
GRANT SELECT ON provider_verifications TO jarvis_app;

-- jarvis-class: provider_verification_events ORG_OWNED
CREATE TABLE provider_verification_events (
  event_id        text        NOT NULL,
  tenant_id       text        NOT NULL,
  verification_id text        NOT NULL,
  event_type      text        NOT NULL,
  from_status     text,
  to_status       text        NOT NULL,
  -- Lukket årsakskodeliste (speiler `PROVIDER_VERIFICATION_REASON_CODES` i contracts; en test holder de to i takt). Aldri fritekst.
  reason_code     text        NOT NULL,
  actor           text        NOT NULL,
  correlation     text,
  txid            bigint      NOT NULL DEFAULT txid_current(),
  occurred_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT provider_verification_events_ver_fk FOREIGN KEY (tenant_id, verification_id) REFERENCES provider_verifications (tenant_id, verification_id),
  CONSTRAINT provider_verification_events_id_ck CHECK (event_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT provider_verification_events_from_ck CHECK (from_status IS NULL OR from_status IN ('not_started', 'pending', 'passed', 'failed', 'expired', 'waived')),
  CONSTRAINT provider_verification_events_to_ck CHECK (to_status IN ('not_started', 'pending', 'passed', 'failed', 'expired', 'waived')),
  CONSTRAINT provider_verification_events_type_ck CHECK (event_type IN ('seeded', 'started', 'passed', 'failed', 'expired', 'waived', 'rerun')),
  CONSTRAINT provider_verification_events_reason_ck CHECK (reason_code IN (
    'seeded', 'started', 'evidence_registered', 'owner_decision', 'provider_changed', 'region_changed', 'data_class_changed', 'terms_changed', 'expired', 'verification_failed', 'waived_by_owner'
  )),
  CONSTRAINT provider_verification_events_actor_ck CHECK (actor ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT provider_verification_events_correlation_ck CHECK (correlation IS NULL OR correlation ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- Kun LOVLIGE (fra > til : type)-trippler (speiler `PROVIDER_VERIFICATION_EVENT_TRIPLES`/`providerVerificationEventTypeFor` i contracts; en test holder de to i takt). Opprettelsen (seeding) har fra-status NULL.
  CONSTRAINT provider_verification_events_transition_ck CHECK (
    (COALESCE(from_status, '') || '>' || to_status || ':' || event_type) = ANY (ARRAY[
      '>not_started:seeded', 'not_started>pending:started', 'not_started>waived:waived', 'pending>passed:passed', 'pending>failed:failed', 'pending>waived:waived', 'passed>pending:rerun', 'passed>expired:expired', 'passed>failed:failed',
      'failed>pending:rerun', 'failed>waived:waived', 'expired>pending:rerun', 'expired>waived:waived', 'waived>pending:rerun', 'waived>expired:expired'
    ])
  ),
  -- Kun LOVLIGE (type : årsak)-par (speiler `PROVIDER_VERIFICATION_EVENT_REASON_PAIRS`).
  CONSTRAINT provider_verification_events_type_reason_ck CHECK (
    (event_type || ':' || reason_code) = ANY (ARRAY[
      'seeded:seeded', 'started:started', 'started:evidence_registered', 'started:owner_decision', 'passed:evidence_registered', 'passed:owner_decision', 'failed:verification_failed', 'expired:expired', 'waived:waived_by_owner',
      'rerun:provider_changed', 'rerun:region_changed', 'rerun:data_class_changed', 'rerun:terms_changed', 'rerun:owner_decision'
    ])
  )
);
CREATE INDEX provider_verification_events_timeline_idx ON provider_verification_events (tenant_id, verification_id, occurred_at, event_id);

ALTER TABLE provider_verification_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_verification_events FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_verification_events_tenant ON provider_verification_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
REVOKE ALL ON TABLE provider_verification_events FROM PUBLIC;
REVOKE ALL ON TABLE provider_verification_events FROM jarvis_app, jarvis_definer;
GRANT SELECT ON provider_verification_events TO jarvis_app;

-- Historikken kan aldri endres eller slettes, heller ikke av admin (ENABLE ALWAYS: gjelder også under `session_replication_role = replica`, samme mønster som 164/174/175).
CREATE FUNCTION jarvis_provider_verification_events_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER provider_verification_events_append_only
  BEFORE UPDATE OR DELETE ON provider_verification_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_provider_verification_events_append_only();
CREATE TRIGGER provider_verification_events_no_truncate
  BEFORE TRUNCATE ON provider_verification_events
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_provider_verification_events_append_only();
ALTER TABLE provider_verification_events ENABLE ALWAYS TRIGGER provider_verification_events_append_only;
ALTER TABLE provider_verification_events ENABLE ALWAYS TRIGGER provider_verification_events_no_truncate;

-- Innsettingsvakt (events): tidspunkt og transaksjons-id settes av databasen; hendelsen MÅ beskrive verifiseringens FAKTISKE tilstand (`to_status` = radens status) og kjede seg på forrige hendelse (`from_status` = forrige `to_status`; den første har NULL).
CREATE FUNCTION jarvis_provider_verification_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur     text;
  last_to text;
BEGIN
  NEW.occurred_at := clock_timestamp();
  NEW.txid := txid_current();
  SELECT v.status INTO cur FROM provider_verifications v WHERE v.tenant_id = NEW.tenant_id AND v.verification_id = NEW.verification_id;
  IF cur IS NULL THEN
    RETURN NEW;
  END IF;
  IF cur IS DISTINCT FROM NEW.to_status THEN
    RAISE EXCEPTION 'provider_verification_event_state_mismatch: %', NEW.verification_id USING ERRCODE = '23514';
  END IF;
  SELECT e.to_status INTO last_to FROM provider_verification_events e WHERE e.tenant_id = NEW.tenant_id AND e.verification_id = NEW.verification_id ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT 1;
  IF NEW.from_status IS DISTINCT FROM last_to THEN
    RAISE EXCEPTION 'provider_verification_event_chain_broken: %', NEW.verification_id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER provider_verification_events_insert_guard
  BEFORE INSERT ON provider_verification_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_provider_verification_events_insert_guard();

-- Innsettingsvakt (provider_verifications): en verifisering seedes ALLTID som `not_started` uten evidens, godkjenningstid eller frist; tidsstemplene settes av databasen.
CREATE FUNCTION jarvis_provider_verifications_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'not_started' THEN
    RAISE EXCEPTION 'provider_verification_must_seed_not_started: %', NEW.verification_id USING ERRCODE = '23514';
  END IF;
  IF NEW.verified_at IS NOT NULL OR NEW.expires_at IS NOT NULL OR NEW.evidence_ref IS NOT NULL THEN
    RAISE EXCEPTION 'provider_verification_seeded_without_evidence: %', NEW.verification_id USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  NEW.status_changed_at := NEW.created_at;
  RETURN NEW;
END
$$;
CREATE TRIGGER provider_verifications_insert_guard
  BEFORE INSERT ON provider_verifications
  FOR EACH ROW EXECUTE FUNCTION jarvis_provider_verifications_insert_guard();

-- Oppdateringsvakt (provider_verifications): (1) identiteten (id, tenant, provider, art, sperrelisten, opphav) er UFORANDERLIG for alle; (2) endring krever admin (runtime har heller ingen UPDATE-grant); (3) statusen følger de lovlige parene (speiler
-- `PROVIDER_VERIFICATION_TRANSITIONS`), `status_changed_at` er databasens; (4) `verified_at` er databasens: satt ved passed/waived, uendret ved expired, tømt ved pending/failed; (5) fristen (`expires_at`) kan kun settes sammen med passed/waived og er da endelig, i fremtiden og høyst
-- 10 år frem; ved `pending`/`failed` tømmes den (en re-kjøring starter forfra). REPARASJON: en frist som ALLEREDE er ugyldig kan rettes til NULL eller en gyldig tid; vaktene avviser aldri en reparasjon.
CREATE FUNCTION jarvis_provider_verifications_update_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  is_admin     boolean;
  exp_poisoned boolean;
  guard_now    timestamptz := clock_timestamp();
BEGIN
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  is_admin := COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false);
  exp_poisoned := OLD.expires_at IS NOT NULL AND NOT (isfinite(OLD.expires_at) AND OLD.expires_at >= timestamptz '1970-01-01 00:00:00+00' AND OLD.expires_at <= guard_now + interval '10 years');
  IF (NEW.verification_id, NEW.tenant_id, NEW.provider, NEW.kind, NEW.blocks, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.verification_id, OLD.tenant_id, OLD.provider, OLD.kind, OLD.blocks, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'provider_verification_registration_is_immutable: %', OLD.verification_id USING ERRCODE = '23514';
  END IF;
  IF NOT is_admin THEN
    RAISE EXCEPTION 'provider_verification_change_requires_admin: %', OLD.verification_id USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status || '>' || NEW.status) = ANY (ARRAY[
      'not_started>pending', 'not_started>waived', 'pending>passed', 'pending>failed', 'pending>waived', 'passed>pending', 'passed>expired', 'passed>failed', 'failed>pending', 'failed>waived', 'expired>pending', 'expired>waived', 'waived>pending', 'waived>expired'
    ])) THEN
      RAISE EXCEPTION 'provider_verification_status_transition_illegal: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    NEW.status_changed_at := guard_now;
    IF NEW.status IN ('passed', 'waived') THEN
      IF NEW.expires_at IS NOT NULL AND (NOT isfinite(NEW.expires_at) OR NEW.expires_at <= guard_now OR NEW.expires_at > guard_now + interval '10 years') THEN
        RAISE EXCEPTION 'provider_verification_expiry_invalid: %', OLD.verification_id USING ERRCODE = '23514';
      END IF;
      NEW.verified_at := guard_now;
    ELSIF NEW.status = 'expired' THEN
      IF (NEW.verified_at, NEW.expires_at) IS DISTINCT FROM (OLD.verified_at, OLD.expires_at) THEN
        RAISE EXCEPTION 'provider_verification_times_are_db_owned: %', OLD.verification_id USING ERRCODE = '23514';
      END IF;
    ELSE
      NEW.verified_at := NULL;
      NEW.expires_at := NULL;
      NEW.evidence_ref := CASE WHEN NEW.status = 'pending' AND OLD.status IN ('passed', 'failed', 'expired', 'waived') THEN NULL ELSE NEW.evidence_ref END;
    END IF;
  ELSE
    IF NEW.status_changed_at IS DISTINCT FROM OLD.status_changed_at OR NEW.verified_at IS DISTINCT FROM OLD.verified_at THEN
      RAISE EXCEPTION 'provider_verification_times_are_db_owned: %', OLD.verification_id USING ERRCODE = '23514';
    END IF;
    IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
      IF NOT (exp_poisoned AND (NEW.expires_at IS NULL OR (isfinite(NEW.expires_at) AND NEW.expires_at > guard_now AND NEW.expires_at <= guard_now + interval '10 years'))) THEN
        RAISE EXCEPTION 'provider_verification_times_are_db_owned: %', OLD.verification_id USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.evidence_ref IS DISTINCT FROM OLD.evidence_ref THEN
      RAISE EXCEPTION 'provider_verification_evidence_changes_with_status: %', OLD.verification_id USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER provider_verifications_update_guard
  BEFORE UPDATE ON provider_verifications
  FOR EACH ROW EXECUTE FUNCTION jarvis_provider_verifications_update_guard();

-- Hver seeding og hvert statusskifte MÅ ha en hendelsesrad (fra > til) skrevet i SAMME transaksjon (txid). Utsatt til commit (samme mønster som 174/175).
-- SISTE ENDRING (fiks-runde 1, L4, samme regel som 175): er oppdateringen radens slutttilstand i transaksjonen, må den siste hendelsen i transaksjonen ende i NØYAKTIG den statusen (en tidligere hendelse med samme (fra, til) dekker ikke en senere endring uten egen hendelse).
CREATE FUNCTION jarvis_provider_verifications_requires_event() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur_status text;
  last_to    text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM provider_verification_events e
       WHERE e.tenant_id = NEW.tenant_id AND e.verification_id = NEW.verification_id AND e.from_status IS NULL AND e.to_status = NEW.status AND e.event_type = 'seeded' AND e.txid = txid_current()
    ) THEN
      RAISE EXCEPTION 'provider_verification_seeded_without_event: %', NEW.verification_id USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
    SELECT 1 FROM provider_verification_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.verification_id = NEW.verification_id AND e.from_status = OLD.status AND e.to_status = NEW.status AND e.txid = txid_current()
  ) THEN
    RAISE EXCEPTION 'provider_verification_status_change_without_event: %', NEW.verification_id USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      SELECT v.status INTO cur_status FROM provider_verifications v WHERE v.tenant_id = NEW.tenant_id AND v.verification_id = NEW.verification_id;
      IF NEW.status IS NOT DISTINCT FROM cur_status THEN
        SELECT e.to_status INTO last_to FROM provider_verification_events e
         WHERE e.tenant_id = NEW.tenant_id AND e.verification_id = NEW.verification_id AND e.txid = txid_current() ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT 1;
        IF last_to IS DISTINCT FROM cur_status THEN
          RAISE EXCEPTION 'provider_verification_status_change_without_event: %', NEW.verification_id USING ERRCODE = '23514';
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER provider_verifications_requires_event_trg
  AFTER INSERT OR UPDATE ON provider_verifications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_provider_verifications_requires_event();

-- En verifisering slettes aldri (heller ikke av admin): historikken (FK fra hendelsene) skal aldri kunne bli foreldreløs.
CREATE FUNCTION jarvis_provider_verifications_no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'provider_verifications_are_never_deleted: (%)', TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER provider_verifications_no_delete
  BEFORE DELETE ON provider_verifications
  FOR EACH ROW EXECUTE FUNCTION jarvis_provider_verifications_no_delete();
CREATE TRIGGER provider_verifications_no_truncate
  BEFORE TRUNCATE ON provider_verifications
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_provider_verifications_no_delete();
ALTER TABLE provider_verifications ENABLE ALWAYS TRIGGER provider_verifications_no_delete;
ALTER TABLE provider_verifications ENABLE ALWAYS TRIGGER provider_verifications_no_truncate;
