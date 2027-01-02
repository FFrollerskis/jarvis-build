-- WP-EV8 del a (HF2 EV-8, D-397, ADR-001 §2.3): UTGIVELSESREGISTERET (dormant bak JARVIS_EV_RELEASE_PLANE). Tre GLOBALE tabeller (en utgivelse er en eier-handling over den delte kodebasen, ikke en tenant-eid ressurs; samme
-- resonnement som endringsregisteret 075): `release_runs` (kandidat, klasse, type og nåværende trinn), `release_events` (append-only hash-kjede etter 075-mønsteret: trinn, utrulling, rollback, avslag og evidens) og
-- `release_manifests` (append-only: image-id per tjeneste, konfig-hash, migrasjonshode, helsedom, LKG-merke).
--
-- Rettigheter: runtime-rollen har KUN SELECT; all skriving er eierens CLI (`ops/nas/release.sh`, admin-pool). Ingenting her utfører, deployer eller ruller tilbake noe.
-- Integritet i databasen selv, ikke bare i appkoden:
--   * en utgivelse starter i `shadow` uten evidens, og trinnene går NØYAKTIG shadow -> staging -> canary -> full (aldri hopp, aldri tilbake); hvert skifte krever en `advanced`-hendelse i SAMME transaksjon;
--   * en forlatt utgivelse går aldri videre, og en tilbakerulling av HVILKEN SOM HELST utgivelse av samme commit, registrert etter utgivelsens plan, stopper den (tilbakerullingen gjelder commiten, ikke bare raden);
--   * en utgivelse kan ikke opprettes uten en `planned`-hendelse (utsatt constraint-trigger); identitet (sha, klasse, type) og bundet evidens kan aldri endres; utgivelser slettes aldri;
--   * E3 kan ikke finnes, og klassen kan ikke ligge under typens gulv (speiler `KIND_MINIMUM_CLASS`, paritetstestet);
--   * `release_events` og `release_manifests` er append-only (UPDATE/DELETE/TRUNCATE forbudt); `seq`, `at`, `txid` og hashene settes av databasen;
--   * en LKG-rad må være frisk.
-- Avgrensning (NOT VERIFIED): en databaseadministrator kan fortsatt skrive om hele kjeden; helse og utrulling i del a er eier-attesterte (utføreren som måler dem kommer i del b).
--
-- EXPAND-ONLY, forover-only. Rollback: tabellene kan stå urørt (eldre kode ignorerer dem); flagget settes tilbake til tomt. Se docs/runbooks/WPEV8_RELEASE_PLANE.md.

-- jarvis-class: release_runs GLOBAL
CREATE TABLE release_runs (
  release_id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  git_sha             text        NOT NULL,
  change_class        text        NOT NULL,
  kind                text        NOT NULL,
  stage               text        NOT NULL DEFAULT 'shadow',
  -- Bundet ÉN gang ved første godkjente trinnskifte (eval-sammenligningen og den attesterte reviewen).
  eval_comparison_id  text,
  review_ref          text,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT release_runs_sha_ck CHECK (git_sha ~ '^[0-9a-f]{40}$'),
  CONSTRAINT release_runs_class_ck CHECK (change_class IN ('E0', 'E1', 'E2')),
  CONSTRAINT release_runs_kind_ck CHECK (kind IN ('prompt', 'personality', 'routing', 'config', 'code', 'schema', 'dependency', 'credential', 'network', 'protected-adjacent')),
  CONSTRAINT release_runs_floor_ck CHECK (
    (kind IN ('schema', 'dependency', 'credential', 'network', 'protected-adjacent') AND change_class = 'E2')
    OR (kind IN ('prompt', 'personality', 'routing') AND change_class IN ('E1', 'E2'))
    OR kind IN ('config', 'code')),
  CONSTRAINT release_runs_stage_ck CHECK (stage IN ('shadow', 'staging', 'canary', 'full')),
  CONSTRAINT release_runs_eval_ck CHECK (eval_comparison_id IS NULL OR eval_comparison_id ~ '^evc_[0-9a-f]{32}$'),
  CONSTRAINT release_runs_review_ck CHECK (review_ref IS NULL OR review_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$')
);
-- Samme eval-evidens kan aldri bære to utgivelser.
CREATE UNIQUE INDEX release_runs_eval_once ON release_runs (eval_comparison_id) WHERE eval_comparison_id IS NOT NULL;
CREATE INDEX release_runs_created_idx ON release_runs (created_at);

-- jarvis-class: release_events GLOBAL
CREATE TABLE release_events (
  seq         bigint      PRIMARY KEY,
  release_id  uuid        REFERENCES release_runs (release_id),
  -- `abandoned`: utgivelsen er lukket uten utrulling og uten å merke commiten som dårlig (kan aldri gå videre; sperrer ikke LKG for commiten).
  event_type  text        NOT NULL CHECK (event_type IN ('planned', 'advanced', 'refused', 'deploy', 'rollback', 'manifest', 'abandoned')),
  stage       text        CHECK (stage IS NULL OR stage IN ('shadow', 'staging', 'canary', 'full')),
  actor       text        NOT NULL CHECK (actor ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  -- kanonisk JSON (sorterte nøkler) skrevet av appen: ids, koder og tall; aldri fritekst eller hemmeligheter
  evidence    text        NOT NULL CHECK (length(evidence) <= 20000 AND jsonb_typeof(evidence::jsonb) = 'object'),
  at          timestamptz NOT NULL,
  txid        bigint      NOT NULL,
  prev_hash   text        NOT NULL,
  entry_hash  text        NOT NULL UNIQUE,
  -- Kun et avslag (f.eks. E3) eller et manifest (LKG-grunnlinjen) kan stå uten en utgivelse.
  CONSTRAINT release_events_run_ck CHECK (release_id IS NOT NULL OR event_type IN ('refused', 'manifest'))
);
CREATE INDEX release_events_release_idx ON release_events (release_id, seq);
CREATE INDEX release_events_type_at_idx ON release_events (event_type, at);

-- jarvis-class: release_manifests GLOBAL
CREATE TABLE release_manifests (
  -- BY DEFAULT (ikke ALWAYS): en UPDATE av en ALWAYS-kolonne feiler før rettighetssjekken, så mc8a-proben av appens rettigheter ville lest den som skrivetilgang.
  manifest_seq    bigint      GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  release_id      uuid        REFERENCES release_runs (release_id),
  git_sha         text        NOT NULL CHECK (git_sha ~ '^[0-9a-f]{40}$'),
  images          jsonb       NOT NULL,
  config_hash     text        NOT NULL CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  migration_head  text        NOT NULL CHECK (migration_head ~ '^[0-9]{3}_[a-z0-9_]{1,80}(\.sql)?$'),
  health          text        NOT NULL CHECK (health IN ('healthy', 'unhealthy', 'unknown')),
  lkg             boolean     NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT release_manifests_lkg_healthy_ck CHECK (NOT lkg OR health = 'healthy'),
  CONSTRAINT release_manifests_images_ck CHECK (
    jsonb_typeof(images) = 'object' AND images <> '{}'::jsonb
    AND NOT jsonb_path_exists(images, '$.* ? (@.type() != "string" || !(@ like_regex "^sha256:[0-9a-f]{64}$"))'))
);
CREATE INDEX release_manifests_release_idx ON release_manifests (release_id, manifest_seq);
CREATE INDEX release_manifests_sha_idx ON release_manifests (git_sha, manifest_seq);

CREATE FUNCTION release_at_text(p_at timestamptz) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$$;

-- Felles hash-formel (speilet i TypeScript `releaseEventHash`). Feltskille: US (0x1f); manglende felt skrives som tom streng (aldri hoppet over, så feltene ikke kan forskyves).
CREATE FUNCTION release_event_hash(p_prev text, p_seq bigint, p_release text, p_type text, p_stage text, p_actor text, p_evidence text, p_at_text text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT encode(sha256(convert_to(
    concat_ws(E'\x1f', p_prev, p_seq::text, coalesce(p_release, ''), p_type, coalesce(p_stage, ''), p_actor, p_evidence, p_at_text),
    'UTF8')), 'hex')
$$;

CREATE FUNCTION release_events_before_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  last_seq bigint;
  last_hash text;
BEGIN
  -- Serialiser alle innsettinger: kjeden har ÉN hode, og seq/prev_hash leses og skrives under samme lås.
  PERFORM pg_advisory_xact_lock(hashtext('jarvis_release_events'));
  SELECT seq, entry_hash INTO last_seq, last_hash FROM release_events ORDER BY seq DESC LIMIT 1;
  NEW.seq := coalesce(last_seq, 0) + 1;
  NEW.prev_hash := coalesce(last_hash, repeat('0', 64));
  -- Databasen eier klokken og transaksjons-id-en: budsjettet telles på `at`, og trinnmaskinen binder skiftet til `txid`.
  NEW.at := clock_timestamp();
  NEW.txid := txid_current();
  NEW.entry_hash := release_event_hash(NEW.prev_hash, NEW.seq, NEW.release_id::text, NEW.event_type, NEW.stage, NEW.actor, NEW.evidence, release_at_text(NEW.at));
  RETURN NEW;
END;
$$;

CREATE FUNCTION release_forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP;
END;
$$;

CREATE FUNCTION release_runs_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  next_stage text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.stage <> 'shadow' OR NEW.eval_comparison_id IS NOT NULL OR NEW.review_ref IS NOT NULL THEN
      RAISE EXCEPTION 'release_stage_machine: en ny utgivelse starter i shadow uten evidens';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.release_id IS DISTINCT FROM OLD.release_id OR NEW.git_sha IS DISTINCT FROM OLD.git_sha OR NEW.change_class IS DISTINCT FROM OLD.change_class
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'release_stage_machine: identiteten til en utgivelse kan ikke endres';
  END IF;
  IF (OLD.eval_comparison_id IS NOT NULL AND NEW.eval_comparison_id IS DISTINCT FROM OLD.eval_comparison_id)
     OR (OLD.review_ref IS NOT NULL AND NEW.review_ref IS DISTINCT FROM OLD.review_ref) THEN
    RAISE EXCEPTION 'release_stage_machine: bundet evidens kan ikke byttes eller fjernes';
  END IF;
  IF NEW.stage IS DISTINCT FROM OLD.stage THEN
    next_stage := CASE OLD.stage WHEN 'shadow' THEN 'staging' WHEN 'staging' THEN 'canary' WHEN 'canary' THEN 'full' END;
    IF next_stage IS NULL OR NEW.stage <> next_stage THEN
      RAISE EXCEPTION 'release_stage_machine: trinn hoppes aldri over og går aldri tilbake (% -> %)', OLD.stage, NEW.stage;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM release_events e WHERE e.release_id = NEW.release_id AND e.event_type = 'advanced' AND e.stage = NEW.stage AND e.txid = txid_current()) THEN
      RAISE EXCEPTION 'release_stage_machine: et trinnskifte krever en advanced-hendelse i samme transaksjon';
    END IF;
    IF EXISTS (SELECT 1 FROM release_events e WHERE e.release_id = NEW.release_id AND e.event_type = 'abandoned') THEN
      RAISE EXCEPTION 'release_stage_machine: en forlatt utgivelse går aldri videre';
    END IF;
    IF EXISTS (SELECT 1 FROM release_events e JOIN release_runs r ON r.release_id = e.release_id
                WHERE r.git_sha = NEW.git_sha AND e.event_type = 'rollback'
                  -- uten planhendelse (kan bare skje ved inngrep utenom appen) teller enhver tilbakerulling av commiten
                  AND e.seq > coalesce((SELECT min(p.seq) FROM release_events p WHERE p.release_id = NEW.release_id AND p.event_type = 'planned'), 0)) THEN
      RAISE EXCEPTION 'release_stage_machine: commiten er rullet tilbake etter at denne utgivelsen ble planlagt';
    END IF;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION release_runs_require_planned() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM release_events e WHERE e.release_id = NEW.release_id AND e.event_type = 'planned' AND e.txid = txid_current()) THEN
    RAISE EXCEPTION 'release_stage_machine: en utgivelse krever en planned-hendelse i samme transaksjon';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER release_events_hash_chain BEFORE INSERT ON release_events FOR EACH ROW EXECUTE FUNCTION release_events_before_insert();
CREATE TRIGGER release_events_no_update_delete BEFORE UPDATE OR DELETE ON release_events FOR EACH ROW EXECUTE FUNCTION release_forbid_mutation();
CREATE TRIGGER release_events_no_truncate BEFORE TRUNCATE ON release_events FOR EACH STATEMENT EXECUTE FUNCTION release_forbid_mutation();
CREATE TRIGGER release_manifests_no_update_delete BEFORE UPDATE OR DELETE ON release_manifests FOR EACH ROW EXECUTE FUNCTION release_forbid_mutation();
CREATE TRIGGER release_manifests_no_truncate BEFORE TRUNCATE ON release_manifests FOR EACH STATEMENT EXECUTE FUNCTION release_forbid_mutation();
CREATE TRIGGER release_runs_stage_machine BEFORE INSERT OR UPDATE ON release_runs FOR EACH ROW EXECUTE FUNCTION release_runs_guard();
CREATE TRIGGER release_runs_no_delete BEFORE DELETE ON release_runs FOR EACH ROW EXECUTE FUNCTION release_forbid_mutation();
CREATE TRIGGER release_runs_no_truncate BEFORE TRUNCATE ON release_runs FOR EACH STATEMENT EXECUTE FUNCTION release_forbid_mutation();
CREATE CONSTRAINT TRIGGER release_runs_planned AFTER INSERT ON release_runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION release_runs_require_planned();

-- Regner kjeden på nytt. Returnerer første `seq` der kjeden er ødelagt (feil prev_hash, feil hash eller hull), ellers NULL.
CREATE FUNCTION release_events_verify() RETURNS bigint LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r record;
  expected_prev text := repeat('0', 64);
  expected_seq bigint := 1;
BEGIN
  FOR r IN SELECT * FROM release_events ORDER BY seq LOOP
    IF r.seq <> expected_seq OR r.prev_hash <> expected_prev OR r.entry_hash <> release_event_hash(
         r.prev_hash, r.seq, r.release_id::text, r.event_type, r.stage, r.actor, r.evidence, release_at_text(r.at)) THEN
      RETURN r.seq;
    END IF;
    expected_prev := r.entry_hash;
    expected_seq := expected_seq + 1;
  END LOOP;
  RETURN NULL;
END;
$$;

-- Runtime-rollen: KUN lesing (drift-vern som 175: alt fjernes før lesingen gis, så en tidligere ALTER DEFAULT PRIVILEGES aldri kan gi bredere tilgang).
REVOKE ALL ON TABLE release_runs, release_events, release_manifests FROM PUBLIC;
REVOKE ALL ON TABLE release_runs, release_events, release_manifests FROM jarvis_app, jarvis_definer;
GRANT SELECT ON release_runs, release_events, release_manifests TO jarvis_app;
REVOKE ALL ON FUNCTION release_at_text(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION release_event_hash(text, bigint, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION release_events_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION release_forbid_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION release_runs_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION release_runs_require_planned() FROM PUBLIC;
REVOKE ALL ON FUNCTION release_events_verify() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION release_at_text(timestamptz) TO jarvis_app;
GRANT EXECUTE ON FUNCTION release_event_hash(text, bigint, text, text, text, text, text, text) TO jarvis_app;
GRANT EXECUTE ON FUNCTION release_events_verify() TO jarvis_app;
