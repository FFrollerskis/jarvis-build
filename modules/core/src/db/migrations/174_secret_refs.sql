-- WP-MC5b (HF3 MC-5 del b, D-MC-04/09/32/36, D-497): PER-ORG SECRET_REF-REGISTER. EXPAND-ONLY (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data). Flagget `JARVIS_MC_VAULT_V2` (off/observe/enforce) styrer hva KODEN gjor med tabellene;
-- databasevaktene under gjelder alltid. Ingen bakfylling: eksisterende statiske `credential_ref` forblir i legacy-stien (connector-registeret) til eieren uttrykkelig registrerer et ref.
--
-- HVA: `secret_refs` er tenantens register over hvilke hemmeligheter den har i hvelvet: en PEKER (`vault_locator`, `orgs/<tenant>/<miljo>/<navn>`) og metadata (miljo, formal, risikoklasse, rotasjonsfrist, tillatte jobbklasser, status, tidsstempler).
-- INGEN secret-verdi finnes i noen kolonne (verdien ligger kun i leverandorens hvelv og leses kun i minnet av resolveren). `secret_ref_id` er ugjennomsiktig og stabil (`sref_` + 26 tegn base32 fra tilfeldige byte) og aldri utledet av verdien.
-- `secret_ref_events` er den append-only historikken (hendelse, arsakskode, aktorreferanse, korrelasjon; aldri verdi, aldri leverandortekst). Hvert statusskifte pa et ref KREVER en hendelse i SAMME transaksjon (utsatt vakt).
-- D-64: registeret, policyen og rotasjonsmodellen er JARVIS_CANONICAL; leverandoren (Infisical, D-35) eier kun verdien. Ingen ny leverandor, ingen SDK.
--
-- Klassifisering (MC8a): begge ORG_OWNED (tenant-eid, RLS FORCE med WITH CHECK). Rettigheter (minste privilegium): runtime-rollen har SELECT pa begge og kolonne-UPDATE KUN pa `secret_refs.last_used_at` (grov bruksregistrering: resolveren skriver hoyst en
-- gang i timen pr ref). Registrering, tilbakekalling, avvikling og rotasjonsmerking er en admin-/CLI-handling (migrate-tjenesten, `ops/nas/vault-refs.sh`), sa en kompromittert runtime hverken kan opprette, endre status pa eller slette et ref.
-- Ingen SECURITY DEFINER; HVER ny triggerfunksjon har `SET search_path = pg_catalog, public, pg_temp` i sin EGEN definisjon (WP-SHADOW1: migrasjon 290 kjorer for lavere nummer pa en eksisterende database, og dekker ikke en senere funksjon).
--
-- Rollback: forover-only (migratoren har ingen ned-migrasjoner). Tabellene kan sta urort: eldre kode ignorerer dem, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC5B_VAULT_V2.md.

-- jarvis-class: secret_refs ORG_OWNED
CREATE TABLE secret_refs (
  secret_ref_id         text        NOT NULL,
  tenant_id             text        NOT NULL REFERENCES tenants (tenant_id),
  environment           text        NOT NULL,
  -- Kort identifikator (aldri fritekst): hva hemmeligheten brukes til, og (der connector-registeret finnes) hvilken connector den hører til (validert mot registeret i koden).
  purpose               text        NOT NULL,
  connector_id          text,
  -- Den statiske `credential_ref` (navnet verktøyene ber om) som dette refet UTTRYKKELIG overtar for tenanten i dette miljoet. NULL = refet nås kun med sin egen `secret_ref_id`.
  credential_ref        text,
  -- En PEKER til hvelvet. Formen er allowlistet og tenant-/miljo-bundet (CHECK under); validert pa nytt ved HVER bruk i koden.
  vault_locator         text        NOT NULL,
  risk_class            text        NOT NULL,
  rotation_max_age_days integer,
  status                text        NOT NULL DEFAULT 'active',
  allowed_job_classes   text[]      NOT NULL,
  created_by            text        NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_rotated_at       timestamptz,
  last_used_at          timestamptz,
  status_changed_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (secret_ref_id),
  UNIQUE (tenant_id, secret_ref_id),
  CONSTRAINT secret_refs_id_ck CHECK (secret_ref_id ~ '^sref_[a-z2-7]{26}$'),
  CONSTRAINT secret_refs_environment_ck CHECK (environment IN ('dev', 'staging', 'prod', 'recovery')),
  CONSTRAINT secret_refs_purpose_ck CHECK (purpose ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT secret_refs_connector_ck CHECK (connector_id IS NULL OR connector_id ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT secret_refs_credential_ref_ck CHECK (credential_ref IS NULL OR credential_ref ~ '^[A-Z][A-Z0-9_]{2,80}$'),
  -- Lokatoren: allowlist-monster, lengdetak, ingen `..`, og tenant-/miljo-segmentene MA vaere radens egne (en lokator for en annen tenant eller et annet miljo kan aldri lagres).
  CONSTRAINT secret_refs_locator_ck CHECK (
    char_length(vault_locator) <= 200
    AND vault_locator ~ '^orgs/[a-z0-9][a-z0-9_-]{1,63}/(dev|staging|prod|recovery)/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
    AND position('..' IN vault_locator) = 0
    AND split_part(vault_locator, '/', 2) = tenant_id
    AND split_part(vault_locator, '/', 3) = environment
  ),
  CONSTRAINT secret_refs_risk_class_ck CHECK (risk_class IN ('A', 'B', 'C', 'D', 'special')),
  -- Day-1-tabellen (HF3 5.4): A 365, B 180, C 90, D 30 dager. En rad kan aldri ha LENGRE maks-alder enn tabellen; `special` (root/recovery) har ingen kalender.
  -- NULL-sikker: en NULL-frist for A-D ville gitt NULL (ikke FALSE) i OR-kjeden, og en CHECK bestar ved NULL; hele uttrykket er derfor pakket i COALESCE (en manglende frist er FALSE).
  CONSTRAINT secret_refs_rotation_ck CHECK (COALESCE(
    (risk_class = 'special' AND rotation_max_age_days IS NULL)
    OR (risk_class = 'A' AND rotation_max_age_days BETWEEN 1 AND 365)
    OR (risk_class = 'B' AND rotation_max_age_days BETWEEN 1 AND 180)
    OR (risk_class = 'C' AND rotation_max_age_days BETWEEN 1 AND 90)
    OR (risk_class = 'D' AND rotation_max_age_days BETWEEN 1 AND 30),
    false
  )),
  CONSTRAINT secret_refs_status_ck CHECK (status IN ('active', 'rotation_required', 'rotating', 'revoked', 'retired')),
  -- NULL-sikker: `<@` og `cardinality` kan gi NULL (en CHECK bestar ved NULL), sa hvert ledd er pakket i COALESCE.
  CONSTRAINT secret_refs_job_classes_ck CHECK (
    COALESCE(cardinality(allowed_job_classes) BETWEEN 1 AND 5, false)
    AND COALESCE(allowed_job_classes <@ ARRAY['interactive', 'background_job', 'scheduled', 'code_job', 'ci']::text[], false)
    AND array_position(allowed_job_classes, NULL) IS NULL
  ),
  CONSTRAINT secret_refs_created_by_ck CHECK (created_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$')
);
CREATE INDEX secret_refs_tenant_env_idx ON secret_refs (tenant_id, environment, status);
-- Hvert levende ref (alt unntatt `retired`) har en egen peker og, hvis det overtar en statisk ref, et eget navn per tenant og miljo. Et tilbakekalt ref STYRER fortsatt navnet (avslag, aldri legacy-fallback); kun `retired` frigir det.
CREATE UNIQUE INDEX secret_refs_live_locator_uq ON secret_refs (tenant_id, vault_locator) WHERE status <> 'retired';
CREATE UNIQUE INDEX secret_refs_live_credential_ref_uq ON secret_refs (tenant_id, environment, credential_ref) WHERE credential_ref IS NOT NULL AND status <> 'retired';

ALTER TABLE secret_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE secret_refs FORCE ROW LEVEL SECURITY;
CREATE POLICY secret_refs_tenant ON secret_refs
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime-rollen: SELECT og kolonne-UPDATE KUN pa `last_used_at`. Aldri INSERT/DELETE/TRUNCATE/REFERENCES/TRIGGER (registrering, statusskifte og avvikling er admin-/CLI-handlinger). Drift-vern (samme monster som MC5a): ALT fjernes fra PUBLIC og fra appens/definer-rollene FOER de to tillatte rettighetene gis, sa en tidligere `ALTER DEFAULT PRIVILEGES` aldri kan gi bredere tilgang (en no-op uten drift).
REVOKE ALL ON TABLE secret_refs FROM PUBLIC;
REVOKE ALL ON TABLE secret_refs FROM jarvis_app, jarvis_definer;
GRANT SELECT ON secret_refs TO jarvis_app;
GRANT UPDATE (last_used_at) ON secret_refs TO jarvis_app;

-- jarvis-class: secret_ref_events ORG_OWNED
CREATE TABLE secret_ref_events (
  event_id       text        NOT NULL,
  tenant_id      text        NOT NULL,
  secret_ref_id  text        NOT NULL,
  event_type     text        NOT NULL,
  from_status    text,
  to_status      text        NOT NULL,
  -- Lukket arsakskodeliste (speiler `SECRET_REF_REASON_CODES` i contracts; en test holder de to i takt). Aldri fritekst, aldri verdi, aldri leverandortekst.
  reason_code    text        NOT NULL,
  -- `person:<id>` (eier-handling) eller `system:<kilde>`.
  actor          text        NOT NULL,
  correlation    text,
  txid           bigint      NOT NULL DEFAULT txid_current(),
  occurred_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT secret_ref_events_ref_fk FOREIGN KEY (tenant_id, secret_ref_id) REFERENCES secret_refs (tenant_id, secret_ref_id),
  CONSTRAINT secret_ref_events_id_ck CHECK (event_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT secret_ref_events_from_ck CHECK (from_status IS NULL OR from_status IN ('active', 'rotation_required', 'rotating', 'revoked', 'retired')),
  CONSTRAINT secret_ref_events_to_ck CHECK (to_status IN ('active', 'rotation_required', 'rotating', 'revoked', 'retired')),
  CONSTRAINT secret_ref_events_reason_ck CHECK (reason_code IN (
    'leak', 'owner_change', 'offboarding', 'permission_change', 'incident_suspected', 'tenant_change',
    'owner_decision', 'registered', 'rotation_started', 'rotation_done', 'rotation_failed', 'superseded', 'no_longer_needed'
  )),
  CONSTRAINT secret_ref_events_actor_ck CHECK (actor ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT secret_ref_events_correlation_ck CHECK (correlation IS NULL OR correlation ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- Kun LOVLIGE (fra > til : type)-trippler (speiler tilstandsmaskinen `SECRET_REF_TRANSITIONS`/`secretRefEventTypeFor` i contracts; en test holder de to i takt). Opprettelsen har fra-status NULL.
  CONSTRAINT secret_ref_events_transition_ck CHECK (
    (COALESCE(from_status, '') || '>' || to_status || ':' || event_type) = ANY (ARRAY[
      '>active:registered',
      'active>rotation_required:rotation_required', 'active>rotating:rotation_started', 'active>revoked:revoked', 'active>retired:retired',
      'rotation_required>rotating:rotation_started', 'rotation_required>active:rotation_completed', 'rotation_required>revoked:revoked', 'rotation_required>retired:retired',
      'rotating>active:rotation_completed', 'rotating>rotation_required:rotation_failed', 'rotating>revoked:revoked', 'rotating>retired:retired',
      'revoked>retired:retired'
    ])
  )
);
CREATE INDEX secret_ref_events_timeline_idx ON secret_ref_events (tenant_id, secret_ref_id, occurred_at, event_id);

ALTER TABLE secret_ref_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE secret_ref_events FORCE ROW LEVEL SECURITY;
CREATE POLICY secret_ref_events_tenant ON secret_ref_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime-rollen: KUN lesing. Hendelsene skrives av admin-/CLI-banen i samme transaksjon som statusskiftet. Samme drift-vern: ALT fjernes fra PUBLIC og fra appens/definer-rollene FOER lesingen gis.
REVOKE ALL ON TABLE secret_ref_events FROM PUBLIC;
REVOKE ALL ON TABLE secret_ref_events FROM jarvis_app, jarvis_definer;
GRANT SELECT ON secret_ref_events TO jarvis_app;

-- Historikken kan aldri endres eller slettes, heller ikke av admin: triggerne gjelder OGSA under `session_replication_role = replica` (ENABLE ALWAYS, samme monster som 164: A-I1). `ALTER TABLE ... DISABLE TRIGGER` krever
-- fortsatt eier/superbruker (DDL) og er synlig i katalogen; `backup.restore` bruker kun INSERT og brytes ikke.
CREATE FUNCTION jarvis_secret_ref_events_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER secret_ref_events_append_only
  BEFORE UPDATE OR DELETE ON secret_ref_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_secret_ref_events_append_only();
CREATE TRIGGER secret_ref_events_no_truncate
  BEFORE TRUNCATE ON secret_ref_events
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_secret_ref_events_append_only();
ALTER TABLE secret_ref_events ENABLE ALWAYS TRIGGER secret_ref_events_append_only;
ALTER TABLE secret_ref_events ENABLE ALWAYS TRIGGER secret_ref_events_no_truncate;

-- Innsettingsvakt (events): tidspunkt og transaksjons-id settes av databasen (ingen baklengs tid, ingen falsk txid); hendelsen MA beskrive refets FAKTISKE tilstand (`to_status` = radens status, sa statusen er endret FOR hendelsen settes inn)
-- og kjede seg pa forrige hendelse (`from_status` = forrige `to_status`; den forste har NULL). Et ref som ikke finnes avvises av FK rett etter denne vakten, med sin egen feilmelding.
CREATE FUNCTION jarvis_secret_ref_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur     text;
  last_to text;
BEGIN
  NEW.occurred_at := clock_timestamp();
  NEW.txid := txid_current();
  SELECT r.status INTO cur FROM secret_refs r WHERE r.tenant_id = NEW.tenant_id AND r.secret_ref_id = NEW.secret_ref_id;
  IF cur IS NULL THEN
    RETURN NEW;
  END IF;
  IF cur IS DISTINCT FROM NEW.to_status THEN
    RAISE EXCEPTION 'secret_ref_event_state_mismatch: %', NEW.secret_ref_id USING ERRCODE = '23514';
  END IF;
  SELECT e.to_status INTO last_to FROM secret_ref_events e WHERE e.tenant_id = NEW.tenant_id AND e.secret_ref_id = NEW.secret_ref_id ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT 1;
  IF NEW.from_status IS DISTINCT FROM last_to THEN
    RAISE EXCEPTION 'secret_ref_event_chain_broken: %', NEW.secret_ref_id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER secret_ref_events_insert_guard
  BEFORE INSERT ON secret_ref_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_secret_ref_events_insert_guard();

-- Innsettingsvakt (secret_refs): et ref registreres ALLTID som `active` uten bruk; tidsstemplene settes av databasen. Baselinen `last_rotated_at` (den eneste tidskolonnen klienten oppgir ved registrering) MA vaere en endelig, fornuftig tid: ikke `infinity`/`-infinity`,
-- ikke for 1970 (utenfor det klientene kan tolke) og ikke mer enn 5 minutter frem i tid. En forgiftet tid ville gjort raden uleselig for lagene over (A-M1).
CREATE FUNCTION jarvis_secret_refs_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'secret_ref_must_register_active: %', NEW.secret_ref_id USING ERRCODE = '23514';
  END IF;
  IF NEW.last_used_at IS NOT NULL THEN
    RAISE EXCEPTION 'secret_ref_registered_without_use: %', NEW.secret_ref_id USING ERRCODE = '23514';
  END IF;
  IF NEW.last_rotated_at IS NOT NULL AND (NOT isfinite(NEW.last_rotated_at) OR NEW.last_rotated_at < timestamptz '1970-01-01 00:00:00+00' OR NEW.last_rotated_at > clock_timestamp() + interval '5 minutes') THEN
    RAISE EXCEPTION 'secret_ref_rotation_invalid: %', NEW.secret_ref_id USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  NEW.status_changed_at := NEW.created_at;
  RETURN NEW;
END
$$;
CREATE TRIGGER secret_refs_insert_guard
  BEFORE INSERT ON secret_refs
  FOR EACH ROW EXECUTE FUNCTION jarvis_secret_refs_insert_guard();

-- Oppdateringsvakt (secret_refs): (1) registreringens identitet (id, tenant, miljo, formal, connector, statisk ref, peker, klasse, frist, jobbklasser, opphav) er UFORANDERLIG for alle: en endring er et NYTT ref; (2) statusen folger de lovlige parene
-- (speiler `SECRET_REF_TRANSITIONS`), og kun admin kan endre den (runtime har heller ingen UPDATE-grant pa kolonnen); (3) en ferdig rotasjon (rotating/rotation_required > active) MA flytte `last_rotated_at` framover (et ref kan aldri settes tilbake til active uten en ny rotasjon),
-- og `last_rotated_at` endres aldri ellers, aldri bakover og aldri mer enn 5 minutter frem i tid; (4) `last_used_at` (den ENE kolonnen runtime kan skrive) kan bare ga framover, MA vaere en endelig tid (aldri `infinity`/`-infinity`, ikke for 1970) og kan ikke ligge mer enn 5 minutter frem
-- i tid: en forgiftet tid ville gjort raden uleselig for lagene over og kunne ikke repareres (A-M1); (5) `status_changed_at` er databasens (endres kun av et statusskifte); (6) et tilbakekalt eller avviklet ref endres ikke (unntatt revoked > retired).
-- REPARASJON: en tid som ALLEREDE er ugyldig (satt utenom vaktene, f.eks. mens triggeren var avslatt) kan rettes til NULL eller en gyldig tid; vaktene avviser aldri en reparasjon (kun en ny ugyldig verdi).
CREATE FUNCTION jarvis_secret_refs_update_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  is_admin boolean;
  used_poisoned boolean;
  rotated_poisoned boolean;
BEGIN
  is_admin := COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false);
  used_poisoned := OLD.last_used_at IS NOT NULL AND NOT (isfinite(OLD.last_used_at) AND OLD.last_used_at >= timestamptz '1970-01-01 00:00:00+00' AND OLD.last_used_at <= clock_timestamp() + interval '5 minutes');
  rotated_poisoned := OLD.last_rotated_at IS NOT NULL AND NOT (isfinite(OLD.last_rotated_at) AND OLD.last_rotated_at >= timestamptz '1970-01-01 00:00:00+00' AND OLD.last_rotated_at <= clock_timestamp() + interval '5 minutes');
  IF (NEW.secret_ref_id, NEW.tenant_id, NEW.environment, NEW.purpose, NEW.connector_id, NEW.credential_ref, NEW.vault_locator, NEW.risk_class, NEW.rotation_max_age_days, NEW.allowed_job_classes, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.secret_ref_id, OLD.tenant_id, OLD.environment, OLD.purpose, OLD.connector_id, OLD.credential_ref, OLD.vault_locator, OLD.risk_class, OLD.rotation_max_age_days, OLD.allowed_job_classes, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'secret_ref_registration_is_immutable: %', OLD.secret_ref_id USING ERRCODE = '23514';
  END IF;
  IF NOT is_admin AND (NEW.status, NEW.status_changed_at, NEW.last_rotated_at) IS DISTINCT FROM (OLD.status, OLD.status_changed_at, OLD.last_rotated_at) THEN
    RAISE EXCEPTION 'secret_ref_change_requires_admin: %', OLD.secret_ref_id USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status || '>' || NEW.status) = ANY (ARRAY[
      'active>rotation_required', 'active>rotating', 'active>revoked', 'active>retired',
      'rotation_required>rotating', 'rotation_required>active', 'rotation_required>revoked', 'rotation_required>retired',
      'rotating>active', 'rotating>rotation_required', 'rotating>revoked', 'rotating>retired',
      'revoked>retired'
    ])) THEN
      RAISE EXCEPTION 'secret_ref_status_transition_illegal: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    NEW.status_changed_at := clock_timestamp();
  ELSIF NEW.status_changed_at IS DISTINCT FROM OLD.status_changed_at THEN
    RAISE EXCEPTION 'secret_ref_status_time_is_db_owned: %', OLD.secret_ref_id USING ERRCODE = '23514';
  ELSIF OLD.status IN ('revoked', 'retired') AND ((NEW.last_rotated_at IS DISTINCT FROM OLD.last_rotated_at AND NOT rotated_poisoned) OR (NEW.last_used_at IS DISTINCT FROM OLD.last_used_at AND NOT used_poisoned)) THEN
    RAISE EXCEPTION 'secret_ref_dead_is_immutable: %', OLD.secret_ref_id USING ERRCODE = '23514';
  END IF;
  IF NEW.last_rotated_at IS DISTINCT FROM OLD.last_rotated_at THEN
    IF rotated_poisoned THEN
      -- reparasjon av en forgiftet baseline: til NULL (ukjent) eller en gyldig tid, aldri til en ny ugyldig verdi
      IF NEW.last_rotated_at IS NOT NULL AND (NOT isfinite(NEW.last_rotated_at) OR NEW.last_rotated_at < timestamptz '1970-01-01 00:00:00+00' OR NEW.last_rotated_at > clock_timestamp() + interval '5 minutes') THEN
        RAISE EXCEPTION 'secret_ref_rotation_invalid: %', OLD.secret_ref_id USING ERRCODE = '23514';
      END IF;
    ELSE
      IF NOT (NEW.status = 'active' AND OLD.status IN ('rotating', 'rotation_required')) THEN
        RAISE EXCEPTION 'secret_ref_rotation_baseline_only_on_completion: %', OLD.secret_ref_id USING ERRCODE = '23514';
      END IF;
      IF NEW.last_rotated_at IS NULL OR (OLD.last_rotated_at IS NOT NULL AND NEW.last_rotated_at < OLD.last_rotated_at) THEN
        RAISE EXCEPTION 'secret_ref_rotation_goes_backwards: %', OLD.secret_ref_id USING ERRCODE = '23514';
      END IF;
      IF NOT isfinite(NEW.last_rotated_at) OR NEW.last_rotated_at < timestamptz '1970-01-01 00:00:00+00' THEN
        RAISE EXCEPTION 'secret_ref_rotation_invalid: %', OLD.secret_ref_id USING ERRCODE = '23514';
      END IF;
      IF NEW.last_rotated_at > clock_timestamp() + interval '5 minutes' THEN
        RAISE EXCEPTION 'secret_ref_rotation_in_future: %', OLD.secret_ref_id USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF NEW.status = 'active' AND OLD.status IN ('rotating', 'rotation_required') THEN
    RAISE EXCEPTION 'secret_ref_rotation_without_new_baseline: %', OLD.secret_ref_id USING ERRCODE = '23514';
  END IF;
  IF NEW.last_used_at IS DISTINCT FROM OLD.last_used_at THEN
    IF NEW.last_used_at IS NULL THEN
      -- en gyldig bruksmarkering kan aldri slettes (bakover); kun en forgiftet kan repareres til NULL
      IF NOT used_poisoned THEN
        RAISE EXCEPTION 'secret_ref_use_goes_backwards: %', OLD.secret_ref_id USING ERRCODE = '23514';
      END IF;
    ELSE
      IF NOT isfinite(NEW.last_used_at) OR NEW.last_used_at < timestamptz '1970-01-01 00:00:00+00' OR NEW.last_used_at > clock_timestamp() + interval '5 minutes' THEN
        RAISE EXCEPTION 'secret_ref_use_invalid: %', OLD.secret_ref_id USING ERRCODE = '23514';
      END IF;
      IF OLD.last_used_at IS NOT NULL AND NOT used_poisoned AND NEW.last_used_at < OLD.last_used_at THEN
        RAISE EXCEPTION 'secret_ref_use_goes_backwards: %', OLD.secret_ref_id USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER secret_refs_update_guard
  BEFORE UPDATE ON secret_refs
  FOR EACH ROW EXECUTE FUNCTION jarvis_secret_refs_update_guard();

-- Hver registrering og hvert statusskifte MA ha en hendelsesrad (fra > til) skrevet i SAMME transaksjon (txid). Utsatt til commit, sa rekkefolgen UPDATE/INSERT er likegyldig (samme monster som org-livssyklusen, 160).
CREATE FUNCTION jarvis_secret_refs_requires_event() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM secret_ref_events e
       WHERE e.tenant_id = NEW.tenant_id AND e.secret_ref_id = NEW.secret_ref_id AND e.from_status IS NULL AND e.to_status = NEW.status AND e.event_type = 'registered' AND e.txid = txid_current()
    ) THEN
      RAISE EXCEPTION 'secret_ref_registered_without_event: %', NEW.secret_ref_id USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
    SELECT 1 FROM secret_ref_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.secret_ref_id = NEW.secret_ref_id AND e.from_status = OLD.status AND e.to_status = NEW.status AND e.txid = txid_current()
  ) THEN
    RAISE EXCEPTION 'secret_ref_status_change_without_event: %', NEW.secret_ref_id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER secret_refs_requires_event_trg
  AFTER INSERT OR UPDATE OF status ON secret_refs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_secret_refs_requires_event();

-- Et ref slettes aldri (heller ikke av admin): avvikling er statusen `retired`. DELETE og TRUNCATE avvises, sa historikken (FK fra hendelsene) aldri kan bli foreldrelos.
CREATE FUNCTION jarvis_secret_refs_no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'secret_refs_are_never_deleted: avvikling er status retired (%)', TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER secret_refs_no_delete
  BEFORE DELETE ON secret_refs
  FOR EACH ROW EXECUTE FUNCTION jarvis_secret_refs_no_delete();
CREATE TRIGGER secret_refs_no_truncate
  BEFORE TRUNCATE ON secret_refs
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_secret_refs_no_delete();
-- Gjelder ogsa under `session_replication_role = replica` (som historikken over og 164): en superbruker kan ikke slette eller tomme registeret ved a sette den rollen.
ALTER TABLE secret_refs ENABLE ALWAYS TRIGGER secret_refs_no_delete;
ALTER TABLE secret_refs ENABLE ALWAYS TRIGGER secret_refs_no_truncate;
