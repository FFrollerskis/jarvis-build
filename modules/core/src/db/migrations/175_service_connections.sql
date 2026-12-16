-- WP-MC6a (HF3 MC-6 del a, D-MC-15, D-497): CONNECTIONS-REGISTER PER ORGANISASJON. EXPAND-ONLY (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data). Flagget `JARVIS_MC_CONNECTIONS` (off/observe/enforce) styrer hva KODEN gjør med tabellene;
-- databasevaktene under gjelder alltid. Ingen bakfylling: eierens eksisterende connectors forblir uregistrerte (den eldre stien, UENDRET) til eieren uttrykkelig registrerer en tilkobling.
--
-- HVA: `service_connections` er tenantens register over sine tilkoblinger til eksterne tjenester: en rad per (miljø, connector, konto) med modus (organization_owned, delegated_user, restricted_finance, ai_provider), status
-- (pending, active, degraded, suspended, revoked, retired), PEKER til hemmeligheten (`secret_ref_id` -> `secret_refs`, MC5b; aldri en verdi), omfang (scopes), datakasse (`DataSensitivity`), den delegerte personen (kun delegated_user; MÅ være medlem i samme tenant) og
-- resultatet av siste verifisering. INGEN verdi finnes i noen kolonne. `connection_id` er ugjennomsiktig og stabil (`conn_` + 26 tegn base32 fra tilfeldige byte). `service_connection_events` er den append-only historikken (hendelse, årsakskode fra lukket liste,
-- aktørreferanse, korrelasjon; aldri verdi eller leverandørtekst). Hvert statusskifte, hver lenking til et secret_ref og hver verifisering KREVER en hendelse i SAMME transaksjon (utsatt vakt).
-- D-64: registeret og livssyklusen er JARVIS_CANONICAL; leverandørene er kilder/adaptere bak eksisterende connector-grenser. Ingen ny leverandør, ingen SDK.
--
-- Klassifisering (MC8a): begge ORG_OWNED (tenant-eid, RLS FORCE med WITH CHECK). Rettigheter (minste privilegium): runtime-rollen har KUN SELECT på begge (gatewayen og pollerne leser). Registrering, statusskifte, lenking, verifisering og
-- avvikling er en admin-/CLI-handling (migrate-tjenesten, `ops/nas/connections.sh`), så en kompromittert runtime hverken kan opprette, endre status på eller slette en tilkobling.
-- Ingen SECURITY DEFINER; HVER ny funksjon har `SET search_path = pg_catalog, public, pg_temp` i sin EGEN definisjon (WP-SHADOW1: migrasjon 290 kjører for lavere nummer på en eksisterende database, og dekker ikke en senere funksjon).
--
-- Rollback: forover-only (migratoren har ingen ned-migrasjoner). Tabellene kan stå urørt: eldre kode ignorerer dem, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC6A_CONNECTIONS.md.

-- Omfang (scopes): lukket tegnsett, lengdetak, ingen duplikater, ingen NULL-elementer, høyst 32. Egen funksjon fordi en CHECK ikke kan inneholde en underspørring; NULL-sikker (en NULL-liste er ugyldig, aldri «bestått»).
CREATE FUNCTION jarvis_connection_scopes_valid(s text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT COALESCE(cardinality(s) BETWEEN 0 AND 32, false)
     AND COALESCE(array_position(s, NULL) IS NULL, false)
     AND NOT EXISTS (SELECT 1 FROM unnest(s) AS x WHERE x !~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$')
     AND COALESCE((SELECT count(DISTINCT x) FROM unnest(s) AS x) = cardinality(s), false)
$$;

-- jarvis-class: service_connections ORG_OWNED
CREATE TABLE service_connections (
  connection_id           text        NOT NULL,
  tenant_id               text        NOT NULL REFERENCES tenants (tenant_id),
  environment             text        NOT NULL,
  mode                    text        NOT NULL,
  connector_id            text        NOT NULL,
  -- Ikke-hemmelig, formatbundet label (liten slug): aldri e-post, telefon eller personnavn som fritekst.
  account_label           text        NOT NULL,
  -- PEKER til hemmeligheten i SAMME tenant (sammensatt FK). NULL tillatt kun mens tilkoblingen ikke er i bruk (pending/suspended/revoked/retired) og for modusen ai_provider (ingen leverandørnøkkel i org-hvelvet).
  secret_ref_id           text,
  scopes                  text[]      NOT NULL DEFAULT '{}',
  status                  text        NOT NULL DEFAULT 'pending',
  -- Det eksisterende sensitivitetsvokabularet (`DataSensitivity`, D-79): ikke et nytt.
  data_class              text        NOT NULL,
  -- Kun for delegated_user: en person som MÅ være medlem av tenanten (sammensatt FK mot person_tenants).
  delegated_person_id     text,
  verification_status     text        NOT NULL DEFAULT 'unverified',
  verified_at             timestamptz,
  verification_expires_at timestamptz,
  created_by              text        NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  status_changed_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (connection_id),
  UNIQUE (tenant_id, connection_id),
  CONSTRAINT service_connections_secret_ref_fk FOREIGN KEY (tenant_id, secret_ref_id) REFERENCES secret_refs (tenant_id, secret_ref_id),
  CONSTRAINT service_connections_delegated_member_fk FOREIGN KEY (delegated_person_id, tenant_id) REFERENCES person_tenants (person_id, tenant_id),
  CONSTRAINT service_connections_id_ck CHECK (connection_id ~ '^conn_[a-z2-7]{26}$'),
  CONSTRAINT service_connections_environment_ck CHECK (environment IN ('dev', 'staging', 'prod', 'recovery')),
  CONSTRAINT service_connections_mode_ck CHECK (mode IN ('organization_owned', 'delegated_user', 'restricted_finance', 'ai_provider')),
  CONSTRAINT service_connections_connector_ck CHECK (connector_id ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT service_connections_label_ck CHECK (account_label ~ '^[a-z][a-z0-9_-]{1,39}$' AND account_label !~ '[0-9]{7,}'),
  CONSTRAINT service_connections_scopes_ck CHECK (jarvis_connection_scopes_valid(scopes)),
  CONSTRAINT service_connections_status_ck CHECK (status IN ('pending', 'active', 'degraded', 'suspended', 'revoked', 'retired')),
  CONSTRAINT service_connections_data_class_ck CHECK (data_class IN ('PUBLIC_OR_LOW_SENSITIVITY', 'PRIVATE', 'BUSINESS_CONFIDENTIAL', 'SECRET_RESTRICTED')),
  CONSTRAINT service_connections_verification_ck CHECK (verification_status IN ('unverified', 'verified', 'failed', 'expired')),
  CONSTRAINT service_connections_created_by_ck CHECK (created_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  -- NULL-sikre CHECK-er (en CHECK består ved NULL): hvert uttrykk over en nullbar kolonne er pakket i COALESCE, så en manglende verdi er FALSE.
  -- delegated_user har ALLTID en person og ingen annen modus har en.
  CONSTRAINT service_connections_delegated_mode_ck CHECK (COALESCE((mode = 'delegated_user') = (delegated_person_id IS NOT NULL), false)),
  -- En delegert tilkobling bærer persondata (aldri den laveste klassen), og finansdata er alltid SECRET_RESTRICTED (D-378).
  CONSTRAINT service_connections_delegated_data_ck CHECK (COALESCE(mode <> 'delegated_user' OR data_class <> 'PUBLIC_OR_LOW_SENSITIVITY', false)),
  CONSTRAINT service_connections_finance_data_ck CHECK (COALESCE(mode <> 'restricted_finance' OR data_class = 'SECRET_RESTRICTED', false)),
  -- En tilkobling i bruk (active/degraded) har et secret_ref, med mindre den er en AI-provider-registrering.
  CONSTRAINT service_connections_secret_required_ck CHECK (COALESCE(secret_ref_id IS NOT NULL OR mode = 'ai_provider' OR status IN ('pending', 'suspended', 'revoked', 'retired'), false)),
  -- Verifiseringens tidsstempler hører til statusen: unverified/failed har ingen; verified/expired har et verifiseringstidspunkt (fristen er valgfri og kun for verified/expired).
  CONSTRAINT service_connections_verification_times_ck CHECK (COALESCE(
    CASE verification_status
      WHEN 'unverified' THEN verified_at IS NULL AND verification_expires_at IS NULL
      WHEN 'failed' THEN verified_at IS NULL AND verification_expires_at IS NULL
      WHEN 'verified' THEN verified_at IS NOT NULL
      WHEN 'expired' THEN verified_at IS NOT NULL
      ELSE false
    END, false))
);
CREATE INDEX service_connections_tenant_env_connector_idx ON service_connections (tenant_id, environment, connector_id, status);
-- Én levende tilkobling per (miljø, connector, label) og per (miljø, connector, delegert person). En avviklet (`retired`) frigir labelen/personen til en ny registrering.
CREATE UNIQUE INDEX service_connections_live_label_uq ON service_connections (tenant_id, environment, connector_id, account_label) WHERE status <> 'retired';
CREATE UNIQUE INDEX service_connections_live_delegated_uq ON service_connections (tenant_id, environment, connector_id, delegated_person_id) WHERE delegated_person_id IS NOT NULL AND status <> 'retired';

ALTER TABLE service_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY service_connections_tenant ON service_connections
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime-rollen: KUN lesing. Aldri INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER (registrering og endring er admin-/CLI-handlinger). Drift-vern (samme mønster som 174): ALT fjernes fra PUBLIC og fra appens/definer-rollene FØR lesingen gis, så en tidligere
-- `ALTER DEFAULT PRIVILEGES` aldri kan gi bredere tilgang (en no-op uten drift).
REVOKE ALL ON TABLE service_connections FROM PUBLIC;
REVOKE ALL ON TABLE service_connections FROM jarvis_app, jarvis_definer;
GRANT SELECT ON service_connections TO jarvis_app;

-- jarvis-class: service_connection_events ORG_OWNED
CREATE TABLE service_connection_events (
  event_id       text        NOT NULL,
  tenant_id      text        NOT NULL,
  connection_id  text        NOT NULL,
  event_type     text        NOT NULL,
  from_status    text,
  to_status      text        NOT NULL,
  -- Lukket årsakskodeliste (speiler `CONNECTION_REASON_CODES` i contracts; en test holder de to i takt). Aldri fritekst, aldri verdi, aldri leverandørtekst.
  reason_code    text        NOT NULL,
  -- `person:<id>` (eier-handling) eller `system:<kilde>`.
  actor          text        NOT NULL,
  correlation    text,
  txid           bigint      NOT NULL DEFAULT txid_current(),
  occurred_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT service_connection_events_conn_fk FOREIGN KEY (tenant_id, connection_id) REFERENCES service_connections (tenant_id, connection_id),
  CONSTRAINT service_connection_events_id_ck CHECK (event_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT service_connection_events_from_ck CHECK (from_status IS NULL OR from_status IN ('pending', 'active', 'degraded', 'suspended', 'revoked', 'retired')),
  CONSTRAINT service_connection_events_to_ck CHECK (to_status IN ('pending', 'active', 'degraded', 'suspended', 'revoked', 'retired')),
  CONSTRAINT service_connection_events_type_ck CHECK (event_type IN (
    'registered', 'activated', 'recovered', 'degraded', 'suspended', 'resumed', 'revoked', 'retired', 'linked', 'verified', 'verification_failed', 'verification_expired'
  )),
  CONSTRAINT service_connection_events_reason_ck CHECK (reason_code IN (
    'registered', 'owner_decision', 'verified', 'verification_failed', 'verification_expired', 'secret_ref_linked', 'secret_ref_replaced', 'recovered',
    'member_unusable', 'org_suspended', 'org_offboarding', 'org_not_active', 'rotation_required', 'rotation_overdue', 'secret_ref_revoked',
    'leak', 'incident_suspected', 'permission_change', 'offboarding', 'owner_change', 'tenant_change', 'superseded', 'no_longer_needed'
  )),
  CONSTRAINT service_connection_events_actor_ck CHECK (actor ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT service_connection_events_correlation_ck CHECK (correlation IS NULL OR correlation ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- Kun LOVLIGE (fra > til : type)-trippler (speiler tilstandsmaskinen `CONNECTION_EVENT_TRIPLES`/`connectionEventTypeFor` i contracts; en test holder de to i takt). Opprettelsen har fra-status NULL. Ikke-statushendelsene (linked, verified, ...) har fra = til.
  CONSTRAINT service_connection_events_transition_ck CHECK (
    (COALESCE(from_status, '') || '>' || to_status || ':' || event_type) = ANY (ARRAY[
      '>pending:registered', 'pending>active:activated', 'pending>suspended:suspended', 'pending>revoked:revoked', 'pending>retired:retired', 'active>degraded:degraded', 'active>suspended:suspended', 'active>revoked:revoked', 'active>retired:retired',
      'degraded>active:recovered', 'degraded>suspended:suspended', 'degraded>revoked:revoked', 'degraded>retired:retired', 'suspended>pending:resumed', 'suspended>active:resumed', 'suspended>revoked:revoked', 'suspended>retired:retired', 'revoked>retired:retired',
      'pending>pending:linked', 'pending>pending:verified', 'pending>pending:verification_failed', 'pending>pending:verification_expired', 'active>active:linked', 'active>active:verified', 'active>active:verification_failed', 'active>active:verification_expired',
      'degraded>degraded:linked', 'degraded>degraded:verified', 'degraded>degraded:verification_failed', 'degraded>degraded:verification_expired', 'suspended>suspended:linked', 'suspended>suspended:verified', 'suspended>suspended:verification_failed', 'suspended>suspended:verification_expired'
    ])
  ),
  -- Kun LOVLIGE (type : årsak)-par (speiler `CONNECTION_EVENT_REASON_PAIRS`): en tilbakekalling kan aldri bære årsaken `verified`.
  CONSTRAINT service_connection_events_type_reason_ck CHECK (
    (event_type || ':' || reason_code) = ANY (ARRAY[
      'registered:registered', 'activated:verified', 'activated:owner_decision', 'recovered:recovered', 'degraded:rotation_required', 'degraded:rotation_overdue', 'degraded:secret_ref_revoked', 'degraded:verification_failed', 'degraded:verification_expired',
      'suspended:owner_decision', 'suspended:incident_suspected', 'suspended:permission_change', 'suspended:tenant_change', 'suspended:org_suspended', 'suspended:member_unusable', 'resumed:owner_decision', 'resumed:recovered',
      'revoked:owner_decision', 'revoked:leak', 'revoked:incident_suspected', 'revoked:permission_change', 'revoked:offboarding', 'revoked:owner_change', 'revoked:tenant_change', 'revoked:org_offboarding', 'revoked:org_not_active', 'revoked:member_unusable',
      'retired:owner_decision', 'retired:superseded', 'retired:no_longer_needed', 'linked:secret_ref_linked', 'linked:secret_ref_replaced', 'verified:verified', 'verification_failed:verification_failed', 'verification_expired:verification_expired'
    ])
  )
);
CREATE INDEX service_connection_events_timeline_idx ON service_connection_events (tenant_id, connection_id, occurred_at, event_id);
-- Pollerne (api/worker) leser nye begrensende hendelser siden sist: indeks på tidspunkt per tenant.
CREATE INDEX service_connection_events_since_idx ON service_connection_events (tenant_id, occurred_at, event_id);

ALTER TABLE service_connection_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_connection_events FORCE ROW LEVEL SECURITY;
CREATE POLICY service_connection_events_tenant ON service_connection_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime-rollen: KUN lesing. Hendelsene skrives av admin-/CLI-banen i samme transaksjon som endringen. Samme drift-vern: ALT fjernes fra PUBLIC og fra appens/definer-rollene FØR lesingen gis.
REVOKE ALL ON TABLE service_connection_events FROM PUBLIC;
REVOKE ALL ON TABLE service_connection_events FROM jarvis_app, jarvis_definer;
GRANT SELECT ON service_connection_events TO jarvis_app;

-- Historikken kan aldri endres eller slettes, heller ikke av admin: triggerne gjelder OGSÅ under `session_replication_role = replica` (ENABLE ALWAYS, samme mønster som 164/174). `ALTER TABLE ... DISABLE TRIGGER` krever fortsatt
-- eier/superbruker (DDL) og er synlig i katalogen; `backup.restore` bruker kun INSERT og brytes ikke.
CREATE FUNCTION jarvis_service_connection_events_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER service_connection_events_append_only
  BEFORE UPDATE OR DELETE ON service_connection_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_service_connection_events_append_only();
CREATE TRIGGER service_connection_events_no_truncate
  BEFORE TRUNCATE ON service_connection_events
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_service_connection_events_append_only();
ALTER TABLE service_connection_events ENABLE ALWAYS TRIGGER service_connection_events_append_only;
ALTER TABLE service_connection_events ENABLE ALWAYS TRIGGER service_connection_events_no_truncate;

-- Innsettingsvakt (events): tidspunkt og transaksjons-id settes av databasen (ingen baklengs tid, ingen falsk txid); hendelsen MÅ beskrive tilkoblingens FAKTISKE tilstand (`to_status` = radens status, så endringen er gjort FØR hendelsen settes inn)
-- og kjede seg på forrige hendelse (`from_status` = forrige `to_status`; den første har NULL). En tilkobling som ikke finnes avvises av FK rett etter denne vakten, med sin egen feilmelding.
CREATE FUNCTION jarvis_service_connection_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur     text;
  last_to text;
BEGIN
  NEW.occurred_at := clock_timestamp();
  NEW.txid := txid_current();
  SELECT c.status INTO cur FROM service_connections c WHERE c.tenant_id = NEW.tenant_id AND c.connection_id = NEW.connection_id;
  IF cur IS NULL THEN
    RETURN NEW;
  END IF;
  IF cur IS DISTINCT FROM NEW.to_status THEN
    RAISE EXCEPTION 'service_connection_event_state_mismatch: %', NEW.connection_id USING ERRCODE = '23514';
  END IF;
  SELECT e.to_status INTO last_to FROM service_connection_events e WHERE e.tenant_id = NEW.tenant_id AND e.connection_id = NEW.connection_id ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT 1;
  IF NEW.from_status IS DISTINCT FROM last_to THEN
    RAISE EXCEPTION 'service_connection_event_chain_broken: %', NEW.connection_id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER service_connection_events_insert_guard
  BEFORE INSERT ON service_connection_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_service_connection_events_insert_guard();

-- Felles kontroll av et secret_ref en tilkobling lenkes til (kalt fra begge vaktene under): refet finnes i SAMME tenant, er levende (aldri tilbakekalt/avviklet), tilhører samme miljø og, når refet oppgir en connector, SAMME connector.
CREATE FUNCTION jarvis_service_connection_check_secret_ref(p_tenant text, p_environment text, p_connector text, p_ref text) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r record;
BEGIN
  SELECT s.status, s.environment, s.connector_id INTO r FROM secret_refs s WHERE s.tenant_id = p_tenant AND s.secret_ref_id = p_ref;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'service_connection_secret_ref_not_found: %', p_ref USING ERRCODE = '23503';
  END IF;
  IF r.status NOT IN ('active', 'rotation_required', 'rotating') THEN
    RAISE EXCEPTION 'service_connection_secret_ref_not_live: %', p_ref USING ERRCODE = '23514';
  END IF;
  IF r.environment IS DISTINCT FROM p_environment THEN
    RAISE EXCEPTION 'service_connection_secret_ref_environment_mismatch: %', p_ref USING ERRCODE = '23514';
  END IF;
  IF r.connector_id IS NOT NULL AND r.connector_id IS DISTINCT FROM p_connector THEN
    RAISE EXCEPTION 'service_connection_secret_ref_connector_mismatch: %', p_ref USING ERRCODE = '23514';
  END IF;
END
$$;

-- Innsettingsvakt (service_connections): en tilkobling registreres ALLTID som `pending` og `unverified` (ingen verifiseringstid, ingen frist); tidsstemplene settes av databasen. En delegert tilkobling krever at personen er et BRUKBART medlem NÅ
-- (status active og innenfor gyldighetsvinduet; sammensatt FK sikrer at raden finnes). Et secret_ref ved registrering kontrolleres som ved lenking.
CREATE FUNCTION jarvis_service_connections_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  m_status      text;
  m_started     boolean;
  m_not_expired boolean;
BEGIN
  IF NEW.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'service_connection_must_register_pending: %', NEW.connection_id USING ERRCODE = '23514';
  END IF;
  IF NEW.verification_status IS DISTINCT FROM 'unverified' OR NEW.verified_at IS NOT NULL OR NEW.verification_expires_at IS NOT NULL THEN
    RAISE EXCEPTION 'service_connection_registered_unverified: %', NEW.connection_id USING ERRCODE = '23514';
  END IF;
  IF NEW.delegated_person_id IS NOT NULL THEN
    SELECT pt.status, (pt.valid_from IS NULL OR pt.valid_from <= now()), (pt.valid_to IS NULL OR pt.valid_to > now()) INTO m_status, m_started, m_not_expired
      FROM person_tenants pt WHERE pt.person_id = NEW.delegated_person_id AND pt.tenant_id = NEW.tenant_id;
    IF m_status IS DISTINCT FROM 'active' OR NOT COALESCE(m_started, false) OR NOT COALESCE(m_not_expired, false) THEN
      RAISE EXCEPTION 'service_connection_delegated_person_not_usable_member: %', NEW.connection_id USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.secret_ref_id IS NOT NULL THEN
    PERFORM jarvis_service_connection_check_secret_ref(NEW.tenant_id, NEW.environment, NEW.connector_id, NEW.secret_ref_id);
  END IF;
  NEW.created_at := clock_timestamp();
  NEW.status_changed_at := NEW.created_at;
  RETURN NEW;
END
$$;
CREATE TRIGGER service_connections_insert_guard
  BEFORE INSERT ON service_connections
  FOR EACH ROW EXECUTE FUNCTION jarvis_service_connections_insert_guard();

-- Oppdateringsvakt (service_connections): (1) registreringens identitet (id, tenant, miljø, modus, connector, label, omfang, datakasse, delegert person, opphav) er UFORANDERLIG for alle: en endring er en NY tilkobling; (2) status, secret_ref og verifisering kan kun
-- endres av admin (runtime har heller ingen UPDATE-grant); (3) statusen følger de lovlige parene (speiler `CONNECTION_TRANSITIONS`), `status_changed_at` er databasens; (4) en avviklet tilkobling endres ikke, en tilbakekalt kan kun avvikles;
-- (5) lenking: et secret_ref kan settes eller byttes (aldri fjernes) og kontrolleres som ved registrering; (6) verifisering: `verified_at` er databasens (satt ved verified, tømt ved failed, uendret ved expired), fristen er endelig, i fremtiden og høyst 10 år frem, og en verifisering kan aldri
-- nullstilles til `unverified`. REPARASJON: en frist som ALLEREDE er ugyldig (satt utenom vaktene, f.eks. mens triggeren var avslått) kan rettes til NULL eller en gyldig tid; vaktene avviser aldri en reparasjon (kun en ny ugyldig verdi).
CREATE FUNCTION jarvis_service_connections_update_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  is_admin     boolean;
  exp_poisoned boolean;
  guard_now    timestamptz := clock_timestamp();
BEGIN
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  is_admin := COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false);
  exp_poisoned := OLD.verification_expires_at IS NOT NULL AND NOT (isfinite(OLD.verification_expires_at) AND OLD.verification_expires_at >= timestamptz '1970-01-01 00:00:00+00' AND OLD.verification_expires_at <= guard_now + interval '10 years');
  IF (NEW.connection_id, NEW.tenant_id, NEW.environment, NEW.mode, NEW.connector_id, NEW.account_label, NEW.scopes, NEW.data_class, NEW.delegated_person_id, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.connection_id, OLD.tenant_id, OLD.environment, OLD.mode, OLD.connector_id, OLD.account_label, OLD.scopes, OLD.data_class, OLD.delegated_person_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'service_connection_registration_is_immutable: %', OLD.connection_id USING ERRCODE = '23514';
  END IF;
  IF NOT is_admin THEN
    RAISE EXCEPTION 'service_connection_change_requires_admin: %', OLD.connection_id USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'retired' THEN
    RAISE EXCEPTION 'service_connection_retired_is_immutable: %', OLD.connection_id USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'revoked' THEN
    IF NEW.status IS DISTINCT FROM 'retired' OR (NEW.secret_ref_id, NEW.verification_status, NEW.verified_at, NEW.verification_expires_at) IS DISTINCT FROM (OLD.secret_ref_id, OLD.verification_status, OLD.verified_at, OLD.verification_expires_at) THEN
      RAISE EXCEPTION 'service_connection_revoked_only_retires: %', OLD.connection_id USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status || '>' || NEW.status) = ANY (ARRAY[
      'pending>active', 'pending>suspended', 'pending>revoked', 'pending>retired', 'active>degraded', 'active>suspended', 'active>revoked', 'active>retired', 'degraded>active', 'degraded>suspended', 'degraded>revoked', 'degraded>retired',
      'suspended>pending', 'suspended>active', 'suspended>revoked', 'suspended>retired', 'revoked>retired'
    ])) THEN
      RAISE EXCEPTION 'service_connection_status_transition_illegal: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    NEW.status_changed_at := guard_now;
  ELSIF NEW.status_changed_at IS DISTINCT FROM OLD.status_changed_at THEN
    RAISE EXCEPTION 'service_connection_status_time_is_db_owned: %', OLD.connection_id USING ERRCODE = '23514';
  END IF;
  IF NEW.secret_ref_id IS DISTINCT FROM OLD.secret_ref_id THEN
    IF NEW.secret_ref_id IS NULL THEN
      RAISE EXCEPTION 'service_connection_secret_ref_cannot_unlink: %', OLD.connection_id USING ERRCODE = '23514';
    END IF;
    PERFORM jarvis_service_connection_check_secret_ref(NEW.tenant_id, NEW.environment, NEW.connector_id, NEW.secret_ref_id);
  END IF;
  IF NEW.verification_status IS DISTINCT FROM OLD.verification_status THEN
    IF NEW.verification_status = 'unverified' THEN
      RAISE EXCEPTION 'service_connection_verification_cannot_reset: %', OLD.connection_id USING ERRCODE = '23514';
    ELSIF NEW.verification_status = 'verified' THEN
      IF NEW.verification_expires_at IS NOT NULL AND (NOT isfinite(NEW.verification_expires_at) OR NEW.verification_expires_at <= guard_now OR NEW.verification_expires_at > guard_now + interval '10 years') THEN
        RAISE EXCEPTION 'service_connection_verification_expiry_invalid: %', OLD.connection_id USING ERRCODE = '23514';
      END IF;
      NEW.verified_at := guard_now;
    ELSIF NEW.verification_status = 'failed' THEN
      NEW.verified_at := NULL;
      NEW.verification_expires_at := NULL;
    ELSE
      IF (NEW.verified_at, NEW.verification_expires_at) IS DISTINCT FROM (OLD.verified_at, OLD.verification_expires_at) THEN
        RAISE EXCEPTION 'service_connection_verification_times_are_db_owned: %', OLD.connection_id USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    IF NEW.verified_at IS DISTINCT FROM OLD.verified_at THEN
      RAISE EXCEPTION 'service_connection_verification_times_are_db_owned: %', OLD.connection_id USING ERRCODE = '23514';
    END IF;
    IF NEW.verification_expires_at IS DISTINCT FROM OLD.verification_expires_at THEN
      IF NEW.verification_status = 'verified' THEN
        IF NEW.verification_expires_at IS NOT NULL AND (NOT isfinite(NEW.verification_expires_at) OR NEW.verification_expires_at <= guard_now OR NEW.verification_expires_at > guard_now + interval '10 years') THEN
          RAISE EXCEPTION 'service_connection_verification_expiry_invalid: %', OLD.connection_id USING ERRCODE = '23514';
        END IF;
        -- en fornyelse (ny frist) registrerer et nytt verifiseringstidspunkt; en ren reparasjon av en forgiftet frist gjør det ikke
        IF NOT exp_poisoned THEN
          NEW.verified_at := guard_now;
        END IF;
      ELSIF NOT (NEW.verification_status = 'expired' AND exp_poisoned AND NEW.verification_expires_at IS NULL) THEN
        RAISE EXCEPTION 'service_connection_verification_times_are_db_owned: %', OLD.connection_id USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER service_connections_update_guard
  BEFORE UPDATE ON service_connections
  FOR EACH ROW EXECUTE FUNCTION jarvis_service_connections_update_guard();

-- Hver registrering, hvert statusskifte, hver lenking og hver verifisering MÅ ha en hendelsesrad skrevet i SAMME transaksjon (txid). Utsatt til commit, så rekkefølgen UPDATE/INSERT er likegyldig (samme mønster som 174 og org-livssyklusen, 160).
-- SISTE ENDRING (fiks-runde 1, L4): hvert statusskifte må ha sin egen hendelse (fra, til), OG når oppdateringen er radens SLUTTTILSTAND i transaksjonen må den siste hendelsen i transaksjonen ende i NØYAKTIG den statusen: en tidligere hendelse
-- med samme (fra, til) i samme transaksjon kan ikke dekke en senere statusendring uten egen hendelse (A -> B med hendelse, B -> A med hendelse, A -> B uten hendelse).
CREATE FUNCTION jarvis_service_connections_requires_event() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur_status text;
  last_to    text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM service_connection_events e
       WHERE e.tenant_id = NEW.tenant_id AND e.connection_id = NEW.connection_id AND e.from_status IS NULL AND e.to_status = NEW.status AND e.event_type = 'registered' AND e.txid = txid_current()
    ) THEN
      RAISE EXCEPTION 'service_connection_registered_without_event: %', NEW.connection_id USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
    SELECT 1 FROM service_connection_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.connection_id = NEW.connection_id AND e.from_status = OLD.status AND e.to_status = NEW.status AND e.txid = txid_current()
  ) THEN
    RAISE EXCEPTION 'service_connection_status_change_without_event: %', NEW.connection_id USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    SELECT c.status INTO cur_status FROM service_connections c WHERE c.tenant_id = NEW.tenant_id AND c.connection_id = NEW.connection_id;
    IF NEW.status IS NOT DISTINCT FROM cur_status THEN
      SELECT e.to_status INTO last_to FROM service_connection_events e
       WHERE e.tenant_id = NEW.tenant_id AND e.connection_id = NEW.connection_id AND e.txid = txid_current() ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT 1;
      IF last_to IS DISTINCT FROM cur_status THEN
        RAISE EXCEPTION 'service_connection_status_change_without_event: %', NEW.connection_id USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  IF NEW.secret_ref_id IS DISTINCT FROM OLD.secret_ref_id AND NOT EXISTS (
    SELECT 1 FROM service_connection_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.connection_id = NEW.connection_id AND e.event_type = 'linked' AND e.txid = txid_current()
  ) THEN
    RAISE EXCEPTION 'service_connection_link_without_event: %', NEW.connection_id USING ERRCODE = '23514';
  END IF;
  IF (NEW.verification_status IS DISTINCT FROM OLD.verification_status OR NEW.verified_at IS DISTINCT FROM OLD.verified_at) AND NOT EXISTS (
    SELECT 1 FROM service_connection_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.connection_id = NEW.connection_id AND e.txid = txid_current()
       AND e.event_type = CASE NEW.verification_status WHEN 'verified' THEN 'verified' WHEN 'failed' THEN 'verification_failed' WHEN 'expired' THEN 'verification_expired' ELSE 'no_such_event' END
  ) THEN
    RAISE EXCEPTION 'service_connection_verification_without_event: %', NEW.connection_id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
-- Uten kolonneliste (`UPDATE OF ...` ser kun på kolonnene som står i SET-listen, ikke på kolonner en BEFORE-trigger endrer, f.eks. `verified_at` ved en fornyelse): funksjonen sammenligner selv OLD og NEW.
CREATE CONSTRAINT TRIGGER service_connections_requires_event_trg
  AFTER INSERT OR UPDATE ON service_connections DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_service_connections_requires_event();

-- En tilkobling slettes aldri (heller ikke av admin): avvikling er statusen `retired`. DELETE og TRUNCATE avvises, så historikken (FK fra hendelsene) aldri kan bli foreldreløs.
CREATE FUNCTION jarvis_service_connections_no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'service_connections_are_never_deleted: avvikling er status retired (%)', TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER service_connections_no_delete
  BEFORE DELETE ON service_connections
  FOR EACH ROW EXECUTE FUNCTION jarvis_service_connections_no_delete();
CREATE TRIGGER service_connections_no_truncate
  BEFORE TRUNCATE ON service_connections
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_service_connections_no_delete();
-- Gjelder også under `session_replication_role = replica` (som historikken over og 164/174): en superbruker kan ikke slette eller tømme registeret ved å sette den rollen.
ALTER TABLE service_connections ENABLE ALWAYS TRIGGER service_connections_no_delete;
ALTER TABLE service_connections ENABLE ALWAYS TRIGGER service_connections_no_truncate;
