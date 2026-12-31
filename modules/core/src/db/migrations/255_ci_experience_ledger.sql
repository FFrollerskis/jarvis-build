-- WP-CI1a (HF6 CI-1): erfaringsregisteret, PASSIV fangst. Expand-only: fire nye tabeller, ingen endring i noen kildetabell, ingen rå nyttelast (kun referanser, digester og lukkede trekk) og ingen
-- fritekstkolonne. Skrives kun av prosjektoren (modules/learning) bak JARVIS_CI_EXPERIENCE (AV). Ingen ACTIVE-tilstand og ingen credential-, policy- eller fullmaktskolonner. Utfall og EVIDENS eies av
-- ev.outcome-ledger (EV-11, D-547): her finnes kun en avledet, lukket utfallstilstand med grunnlag, aldri evidensrader. Oppbevaring: `retain_until` settes ut fra kildens vindu og kan aldri flyttes etterpå
-- (det faktiske vinduet er en eierbeslutning). Alt er scopet per (tenant, minneområde); helse og gjesterom kan aldri lagres.
SET LOCAL lock_timeout = '10s';

-- En erfaring er én projeksjon av én kilderad. `source_digest` er unik per (tenant, kilde): et nytt forsøk eller en krasj midt i en runde kan aldri gi to erfaringer. `experience_id` er deterministisk.
-- Trekkene er lukkede nøkler med identifikatorformede verdier; rå innhold (mål, kontrakt, resultat, før-/ettertilstand, faktaobjekt, feiltekst) finnes aldri her.
-- jarvis-class: ci_experiences ORG_OWNED
CREATE TABLE ci_experiences (
  tenant_id            text NOT NULL REFERENCES tenants (tenant_id),
  experience_id        text NOT NULL CHECK (experience_id ~ '^exp_[0-9a-f]{32}$'),
  memory_space_id      text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  person_id            text CHECK (person_id IS NULL OR person_id ~ '^[^[:space:][:cntrl:]]{1,200}$'),
  task_id              text CHECK (task_id IS NULL OR task_id ~ '^[^[:space:][:cntrl:]]{1,200}$'),
  session_id           text CHECK (session_id IS NULL OR session_id ~ '^[^[:space:][:cntrl:]]{1,200}$'),
  source_id            text NOT NULL CHECK (source_id IN ('tool_executions', 'situation_signal_log', 'tasks')),
  source_digest        text NOT NULL CHECK (source_digest ~ '^k_[0-9a-f]{32}$'),
  source_ref           text NOT NULL CHECK (source_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'),
  situation_digest     text CHECK (situation_digest IS NULL OR situation_digest ~ '^k_[0-9a-f]{32}$'),
  trace_ref            text CHECK (trace_ref IS NULL OR trace_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'),
  experience_type      text NOT NULL CHECK (experience_type IN ('tool_outcome', 'task_outcome', 'situation_observed')),
  task_family          text NOT NULL CHECK (task_family = 'UNKNOWN' OR task_family ~ '^[a-z]+([.][a-z_]+)+$'),
  family_reason        text NOT NULL CHECK (family_reason ~ '^[a-z_]{1,60}$'),
  risk_ceiling         text CHECK (risk_ceiling IS NULL OR risk_ceiling IN ('A', 'B', 'C', 'D')),
  -- SECRET_RESTRICTED kan ikke lagres: begrenset materiale utelates helt (D-378), det lagres aldri med en merkelapp.
  data_sensitivity     text CHECK (data_sensitivity IS NULL OR data_sensitivity IN ('PUBLIC_OR_LOW_SENSITIVITY', 'PRIVATE', 'BUSINESS_CONFIDENTIAL')),
  learning_eligible    boolean NOT NULL,
  -- Kun blokkeringer som IKKE er en utelatelse: en erfaring med en `restricted_*`- eller ukjent-rom-blokk lagres aldri, så den kan heller ikke settes inn ved en feil.
  learning_blocks      text[] NOT NULL DEFAULT '{}' CHECK (learning_blocks <@ ARRAY['unknown_family', 'family_not_eligible', 'sensitivity_unknown', 'facts_missing']::text[]),
  missing_facts        text[] NOT NULL DEFAULT '{}' CHECK (missing_facts <@ ARRAY['action_class', 'tool_name', 'action', 'agent_profile', 'situation_stage', 'data_sensitivity', 'memory_space']::text[]),
  -- Ingen trekk om tilstand som endres senere i kilden (status, avklaring, forsøk): utfallet har egne, oppdaterbare kolonner, og et foreldet trekk ville motsagt det.
  features             jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(features) = 'object'
    AND (features - ARRAY['tool_id', 'action', 'action_class', 'effect', 'actor_kind', 'signal_source', 'event_type', 'domain', 'stage', 'priority', 'notified', 'signal_outcome',
                          'profile', 'cancel_requested']::text[]) = '{}'::jsonb
    AND NOT jsonb_path_exists(features, 'strict $.* ? (@.type() == "object" || @.type() == "array" || @.type() == "null")')
    AND NOT jsonb_path_exists(features, 'strict $.* ? (@.type() == "string" && (!(@ like_regex "^[A-Za-z0-9_.:-]{1,100}$") || @ like_regex "[A-Za-z0-9]{32,}"))')
    AND NOT jsonb_path_exists(features, 'strict $.* ? (@.type() == "number" && (@ < 0 || @ > 1000000))')
    AND octet_length(features::text) <= 700
  ),
  -- Utfallet følger verifisert bevis: UNKNOWN er ikke suksess, og hver tilstand har et lukket sett grunnlag.
  outcome_status       text NOT NULL CHECK (outcome_status IN ('SUCCESS', 'FAILED', 'UNKNOWN')),
  outcome_basis        text NOT NULL,
  outcome_observed_at  timestamptz NOT NULL,
  -- Hendelsestid (kildens) og kunnskapstid (når kilden ble kjent: grensen etterpåklokskap måles mot).
  occurred_at          timestamptz NOT NULL,
  observed_at          timestamptz NOT NULL,
  captured_at          timestamptz NOT NULL DEFAULT now(),
  retain_until         timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, experience_id),
  UNIQUE (tenant_id, source_id, source_digest),
  UNIQUE (tenant_id, memory_space_id, experience_id),
  CHECK (learning_eligible = (cardinality(learning_blocks) = 0)),
  CHECK (NOT learning_eligible OR (data_sensitivity IS NOT NULL AND task_family <> 'UNKNOWN')),
  CHECK (
    (outcome_status = 'SUCCESS' AND outcome_basis IN ('postcondition', 'read_completed', 'owner_resolved'))
    OR (outcome_status = 'FAILED' AND outcome_basis IN ('reported_failure', 'owner_resolved'))
    OR (outcome_status = 'UNKNOWN' AND outcome_basis IN ('no_evidence', 'self_reported', 'cancelled', 'unverified', 'not_terminal'))
  )
);
CREATE INDEX ci_experiences_person_idx ON ci_experiences (tenant_id, memory_space_id, person_id);
CREATE INDEX ci_experiences_retention_idx ON ci_experiences (tenant_id, retain_until);
CREATE INDEX ci_experiences_situation_idx ON ci_experiences (tenant_id, situation_digest) WHERE situation_digest IS NOT NULL;
CREATE INDEX ci_experiences_recent_idx ON ci_experiences (tenant_id, occurred_at DESC, experience_id);

-- Uforanderlig i alt annet enn utfallet. Utfallet FØLGER kilden (en projeksjon har ingen egen mening): UNKNOWN kan bli verifisert, og et verifisert utfall erstattes KUN av et strengt NYERE skriv i kilden
-- (en ny utførelse under samme nøkkel, eller eierens avklaring) - aldri av en eldre eller samme observasjon.
CREATE FUNCTION ci_experiences_guard_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['outcome_status', 'outcome_basis', 'outcome_observed_at']::text[]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['outcome_status', 'outcome_basis', 'outcome_observed_at']::text[]) THEN
    RAISE EXCEPTION 'ci_experiences_immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.outcome_observed_at < OLD.outcome_observed_at THEN
    RAISE EXCEPTION 'ci_outcome_time_moved_back' USING ERRCODE = '23514';
  END IF;
  IF OLD.outcome_status <> 'UNKNOWN' AND (NEW.outcome_status, NEW.outcome_basis) IS DISTINCT FROM (OLD.outcome_status, OLD.outcome_basis) AND NEW.outcome_observed_at <= OLD.outcome_observed_at THEN
    RAISE EXCEPTION 'ci_outcome_rewrite_without_new_fact' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER ci_experiences_guard_update_trg BEFORE UPDATE ON ci_experiences FOR EACH ROW EXECUTE FUNCTION ci_experiences_guard_update();

CREATE FUNCTION ci_stamp_captured_at() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.captured_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER ci_experiences_stamp_trg BEFORE INSERT ON ci_experiences FOR EACH ROW EXECUTE FUNCTION ci_stamp_captured_at();

-- Unnlatelse (situasjonsmotoren lot være, og situasjonen eskalerte senere). Beslutningsfeltene er det som var KJENT da (kopiert fra erfaringen, håndhevet av triggeren); `later_*` er etterpåklokskap
-- og står for seg selv. En vurdering av unnlatelsen (gjennomgang) er ikke bygget: `review_state` kan kun være 'unreviewed'.
-- jarvis-class: ci_missed_opportunities ORG_OWNED
CREATE TABLE ci_missed_opportunities (
  tenant_id            text NOT NULL REFERENCES tenants (tenant_id),
  opportunity_id       text NOT NULL CHECK (opportunity_id ~ '^mop_[0-9a-f]{32}$'),
  memory_space_id      text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  experience_id        text NOT NULL,
  person_id            text CHECK (person_id IS NULL OR person_id ~ '^[^[:space:][:cntrl:]]{1,200}$'),
  situation_digest     text NOT NULL CHECK (situation_digest ~ '^k_[0-9a-f]{32}$'),
  hindsight_boundary   timestamptz NOT NULL,
  decision_stage       text NOT NULL CHECK (decision_stage IN ('ignore', 'remember')),
  decision_priority    text NOT NULL CHECK (decision_priority IN ('low', 'normal', 'high')),
  decision_notified    boolean NOT NULL,
  why_no_action        text NOT NULL CHECK (why_no_action IN ('engine_stage_ignore', 'engine_stage_remember')),
  later_signal_digest  text NOT NULL CHECK (later_signal_digest ~ '^k_[0-9a-f]{32}$'),
  later_stage          text NOT NULL CHECK (later_stage IN ('ignore', 'remember', 'inform', 'suggest', 'act', 'act_notify', 'escalate')),
  later_priority       text NOT NULL CHECK (later_priority IN ('low', 'normal', 'high')),
  later_observed_at    timestamptz NOT NULL,
  severity             text NOT NULL CHECK (severity IN ('normal', 'high')),
  review_state         text NOT NULL DEFAULT 'unreviewed' CHECK (review_state = 'unreviewed'),
  captured_at          timestamptz NOT NULL DEFAULT now(),
  retain_until         timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, opportunity_id),
  UNIQUE (tenant_id, experience_id),
  FOREIGN KEY (tenant_id, memory_space_id, experience_id) REFERENCES ci_experiences (tenant_id, memory_space_id, experience_id) ON DELETE CASCADE,
  CHECK (later_observed_at > hindsight_boundary),
  CHECK (later_stage IN ('act', 'act_notify', 'escalate') OR later_priority = 'high'),
  CHECK ((severity = 'high') = (later_priority = 'high' OR later_stage = 'escalate')),
  CHECK (why_no_action = 'engine_stage_' || decision_stage)
);
CREATE INDEX ci_missed_opportunities_retention_idx ON ci_missed_opportunities (tenant_id, retain_until);
CREATE INDEX ci_missed_opportunities_later_idx ON ci_missed_opportunities (tenant_id, later_signal_digest);

-- Etterpåklokskapsgrensen håndheves i databasen: unnlatelsen må stå på en situasjonserfaring, og hvert beslutningsfelt må være NØYAKTIG det erfaringen hadde da den ble kjent.
CREATE FUNCTION ci_missed_opportunities_guard_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e ci_experiences%ROWTYPE;
BEGIN
  SELECT * INTO e FROM ci_experiences x WHERE x.tenant_id = NEW.tenant_id AND x.memory_space_id = NEW.memory_space_id AND x.experience_id = NEW.experience_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ci_missed_without_experience' USING ERRCODE = '23503';
  END IF;
  IF e.source_id <> 'situation_signal_log'
     OR NEW.hindsight_boundary IS DISTINCT FROM e.observed_at
     OR NEW.situation_digest IS DISTINCT FROM e.situation_digest
     OR NEW.person_id IS DISTINCT FROM e.person_id
     OR NEW.decision_stage IS DISTINCT FROM (e.features ->> 'stage')
     OR NEW.decision_priority IS DISTINCT FROM (e.features ->> 'priority')
     OR NEW.decision_notified IS DISTINCT FROM ((e.features ->> 'notified')::boolean) THEN
    RAISE EXCEPTION 'ci_missed_hindsight_mismatch' USING ERRCODE = '23514';
  END IF;
  NEW.captured_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER ci_missed_opportunities_guard_insert_trg BEFORE INSERT ON ci_missed_opportunities FOR EACH ROW EXECUTE FUNCTION ci_missed_opportunities_guard_insert();

-- Korreksjon i samme økt (CorrectionReceived): kun referanser og lukkede felt, aldri korreksjonsteksten.
-- jarvis-class: ci_session_deltas ORG_OWNED
CREATE TABLE ci_session_deltas (
  tenant_id            text NOT NULL REFERENCES tenants (tenant_id),
  delta_id             text NOT NULL CHECK (delta_id ~ '^sd_[0-9a-f]{32}$'),
  memory_space_id      text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  person_id            text CHECK (person_id IS NULL OR person_id ~ '^[^[:space:][:cntrl:]]{1,200}$'),
  session_id           text CHECK (session_id IS NULL OR session_id ~ '^[^[:space:][:cntrl:]]{1,200}$'),
  task_id              text CHECK (task_id IS NULL OR task_id ~ '^[^[:space:][:cntrl:]]{1,200}$'),
  event_digest         text NOT NULL CHECK (event_digest ~ '^k_[0-9a-f]{32}$'),
  correction_type      text NOT NULL CHECK (correction_type = 'correction'),
  correction_scope     text NOT NULL CHECK (correction_scope IN ('session', 'person', 'memory_space', 'tenant')),
  confirmation         text NOT NULL CHECK (confirmation IN ('unconfirmed', 'confirmed', 'rejected')),
  -- Erfarings-id, eller slag med DIGEST av id-en: en rå kildenøkkel (idempotensnøkler settes av kallere) kan ikke lagres.
  prior_ref            text NOT NULL CHECK (prior_ref ~ '^(experience:exp_[0-9a-f]{32}|[a-z_]{1,40}:k_[0-9a-f]{32})$'),
  target_ref           text CHECK (target_ref IS NULL OR target_ref ~ '^(experience:exp_[0-9a-f]{32}|[a-z_]{1,40}:k_[0-9a-f]{32})$'),
  corrected_at         timestamptz NOT NULL,
  captured_at          timestamptz NOT NULL DEFAULT now(),
  retain_until         timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, delta_id),
  UNIQUE (tenant_id, event_digest)
);
CREATE INDEX ci_session_deltas_retention_idx ON ci_session_deltas (tenant_id, retain_until);
CREATE INDEX ci_session_deltas_person_idx ON ci_session_deltas (tenant_id, memory_space_id, person_id);
CREATE INDEX ci_session_deltas_prior_idx ON ci_session_deltas (tenant_id, prior_ref);
CREATE TRIGGER ci_session_deltas_stamp_trg BEFORE INSERT ON ci_session_deltas FOR EACH ROW EXECUTE FUNCTION ci_stamp_captured_at();

-- Prosjektorens merker: hva som er vurdert, med hvilken kildetilstand. Ingen innhold og ingen person: kun digesten av kildenøkkelen. `suppressed` (eier har glemt den, eller raden er eldre enn en
-- fullført sletting) kan aldri oppheves, og slettes bare av en slettetransaksjon. Uten tenant-scoped merker ville utelatte rader bli vurdert på nytt i hver runde.
-- jarvis-class: ci_capture_marks ORG_OWNED
CREATE TABLE ci_capture_marks (
  tenant_id            text NOT NULL REFERENCES tenants (tenant_id),
  source_id            text NOT NULL CHECK (source_id IN ('tool_executions', 'situation_signal_log', 'tasks', 'events')),
  source_digest        text NOT NULL CHECK (source_digest ~ '^k_[0-9a-f]{32}$'),
  disposition          text NOT NULL CHECK (disposition IN ('captured', 'excluded_restricted', 'excluded_untrusted', 'space_unknown', 'invalid', 'suppressed')),
  source_state         text NOT NULL CHECK (source_state ~ '^[A-Za-z0-9_.@:+-]{1,80}$'),
  anchor_at            timestamptz NOT NULL,
  marked_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source_id, source_digest)
);
CREATE INDEX ci_capture_marks_anchor_idx ON ci_capture_marks (tenant_id, anchor_at);

CREATE FUNCTION ci_capture_marks_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.disposition = 'suppressed' AND NEW.disposition <> 'suppressed' THEN
      RAISE EXCEPTION 'ci_suppression_is_final' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.disposition = 'suppressed' AND current_setting('jarvis.erasure_in_progress', true) IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'ci_suppression_is_final' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER ci_capture_marks_guard_trg BEFORE UPDATE OR DELETE ON ci_capture_marks FOR EACH ROW EXECUTE FUNCTION ci_capture_marks_guard();

-- Unnlatelser og korreksjoner er uforanderlige (kun INSERT og DELETE; DELETE trengs for oppbevaring, eierens glemming og erasure).
CREATE FUNCTION ci_reject_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'ci_row_immutable' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER ci_missed_opportunities_immutable_trg BEFORE UPDATE ON ci_missed_opportunities FOR EACH ROW EXECUTE FUNCTION ci_reject_update();
CREATE TRIGGER ci_session_deltas_immutable_trg BEFORE UPDATE ON ci_session_deltas FOR EACH ROW EXECUTE FUNCTION ci_reject_update();

-- Minste rettigheter: UPDATE kun på utfallet (erfaringer) og på merkets tilstand.
GRANT SELECT, INSERT, DELETE ON ci_experiences TO jarvis_app;
GRANT UPDATE (outcome_status, outcome_basis, outcome_observed_at) ON ci_experiences TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON ci_missed_opportunities TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON ci_session_deltas TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON ci_capture_marks TO jarvis_app;
GRANT UPDATE (disposition, source_state, anchor_at, marked_at) ON ci_capture_marks TO jarvis_app;

ALTER TABLE ci_experiences ENABLE ROW LEVEL SECURITY;
ALTER TABLE ci_experiences FORCE ROW LEVEL SECURITY;
CREATE POLICY ci_experiences_tenant ON ci_experiences
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY ci_experiences_space ON ci_experiences AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE ci_missed_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE ci_missed_opportunities FORCE ROW LEVEL SECURITY;
CREATE POLICY ci_missed_opportunities_tenant ON ci_missed_opportunities
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY ci_missed_opportunities_space ON ci_missed_opportunities AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE ci_session_deltas ENABLE ROW LEVEL SECURITY;
ALTER TABLE ci_session_deltas FORCE ROW LEVEL SECURITY;
CREATE POLICY ci_session_deltas_tenant ON ci_session_deltas
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY ci_session_deltas_space ON ci_session_deltas AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE ci_capture_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE ci_capture_marks FORCE ROW LEVEL SECURITY;
CREATE POLICY ci_capture_marks_tenant ON ci_capture_marks
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
