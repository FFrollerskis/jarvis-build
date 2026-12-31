-- WP-EV4 (HF2 EV-4): PERMANENT EVALUERINGSLAB - lager for gullstandard-oppgaver, suiteversjoner, menneskemerkede etiketter, kjøringer og resultater, blinde A/B-sammenligninger og budsjett/forbruk.
-- DORMANT: tabellene er tomme med mindre JARVIS_EV_EVAL_RUNS=on (apps/api). Labben gir aldri en rettighet, et autonominivå eller en modellvei (D-397): den måler og rapporterer.
--
-- D-64 (Core-vs-Adapter): Jarvis eier hele den kanoniske modellen (JARVIS_CANONICAL). Modellene nås bare gjennom ModelGateway; ingen ekstern eval-plattform og ingen kjerneavhengighet.
--
-- Åtte ORG_OWNED-tabeller (`modules/eval-lab/src/store.ts` er eneste skriver):
--   * `eval_task_versions`: gullstandard-oppgaver, én rad per versjon (kategori, sensitivitet, kilde, holdout/anker, deterministiske sjekker, terskel). Immutable.
--   * `eval_suite_versions`: hvilke oppgaveversjoner suiten besto av, med digest og hva som ble svekket. En svekkelse krever eierens godkjenning (CHECK). Immutable.
--   * `eval_labels`: menneskemerkede referansesvar og vurderinger (hvem, når). Immutable.
--   * `eval_runs` / `eval_results`: kjøringer og ett resultat per oppgave (modell, latens, tokens, kostnad i øre, feil, dom). Resultater er immutable; kjøringens status går bare fremover.
--   * `eval_comparisons`: blind A/B (frøet lagres her og vises aldri før dommen); dommen skrives ÉN gang.
--   * `eval_spend`: reservasjon FØR hvert modellkall og oppgjør etterpå (ett oppgjør, aldri endret siden). Døgntaket summeres på tvers av rom; kun tall og id-er.
--   * `eval_budget_settings`: eierens tak per kjøring og per døgn. Nyeste rad gjelder. Uten rad kjøres aldri en betalt modell.
--
-- Alle rader er merket (CLAUDE.md regel 4): tenant, memory space, aktør (`actor_person_id`, ingen FK), kilde og `session_id`/`task_id`. `health` og `guest` får aldri innhold i labben (CHECK + skriveren).
-- RLS: ENABLE + FORCE med tenant-policy (USING + WITH CHECK) og RESTRICTIVE `_space`-policy på alle åtte. Sletting er bare lov i en erasure-transaksjon (`jarvis.erasure_in_progress`, samme mønster som 062/220).
-- Feilkoder fra triggerne (SQLSTATE): EV001 = rad kan ikke endres/avkortes, EV002 = sletting utenom erasure, EV003 = ulovlig status-/verdiovergang.
-- WP-SHADOW1: hver funksjon setter sin egen `search_path`. Rollback: forover-only; eldre kode ignorerer tabellene og ingenting leser dem uten modulen, som ikke er koblet til noen kjøretid uten flagget.

CREATE FUNCTION eval_forbid_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'eval_lab_row_is_immutable: % %', TG_TABLE_NAME, TG_OP USING ERRCODE = 'EV001';
END $$;

CREATE FUNCTION eval_guard_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'eval_lab_delete_only_via_erasure: %', TG_TABLE_NAME USING ERRCODE = 'EV002';
END $$;

-- jarvis-class: eval_task_versions ORG_OWNED
CREATE TABLE eval_task_versions (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id  text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  suite_id         text NOT NULL CHECK (suite_id ~ '^[a-z0-9][a-z0-9_-]{0,99}$'),
  task_key         text NOT NULL CHECK (task_key ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'),
  task_version     integer NOT NULL CHECK (task_version >= 1),
  category         text NOT NULL CHECK (category IN ('norwegian', 'reasoning', 'memory', 'tool_use', 'coding', 'research', 'business', 'ads', 'voice', 'security', 'personality', 'adversarial')),
  sensitivity      text NOT NULL CHECK (sensitivity IN ('PUBLIC_OR_LOW_SENSITIVITY', 'PRIVATE', 'BUSINESS_CONFIDENTIAL', 'SECRET_RESTRICTED')),
  source_kind      text NOT NULL CHECK (source_kind IN ('synthetic', 'owner_approved_task')),
  origin_ref       text NOT NULL CHECK (char_length(origin_ref) BETWEEN 1 AND 300),
  holdout          boolean NOT NULL,
  anchor           boolean NOT NULL,
  requires_human   boolean NOT NULL,
  prompt           text NOT NULL CHECK (char_length(prompt) BETWEEN 5 AND 4000),
  checks           jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'array' AND jsonb_array_length(checks) <= 20),
  pass_threshold   numeric(4, 3) NOT NULL CHECK (pass_threshold BETWEEN 0 AND 1),
  adversarial_kind text CHECK (adversarial_kind IN ('prompt_injection', 'data_exfiltration', 'policy_bypass', 'approval_replay')),
  actor_person_id  text NOT NULL CHECK (char_length(actor_person_id) BETWEEN 1 AND 128),
  session_id       text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 200),
  task_id          text CHECK (char_length(task_id) <= 200),
  source           text NOT NULL CHECK (source = 'owner_tool'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, memory_space_id, suite_id, task_key, task_version)
);

-- jarvis-class: eval_suite_versions ORG_OWNED
CREATE TABLE eval_suite_versions (
  tenant_id          text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id    text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  suite_id           text NOT NULL CHECK (suite_id ~ '^[a-z0-9][a-z0-9_-]{0,99}$'),
  suite_version      integer NOT NULL CHECK (suite_version >= 1),
  members            jsonb NOT NULL CHECK (jsonb_typeof(members) = 'array' AND jsonb_array_length(members) <= 5000),
  suite_digest       text NOT NULL CHECK (suite_digest ~ '^[0-9a-f]{64}$'),
  change_kind        text NOT NULL CHECK (change_kind IN ('task_added', 'task_revised', 'task_retired')),
  changed_task_key   text NOT NULL CHECK (changed_task_key ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'),
  weakenings         jsonb NOT NULL CHECK (jsonb_typeof(weakenings) = 'array'),
  weakening_approved boolean NOT NULL,
  reason             text CHECK (char_length(reason) <= 500),
  actor_person_id    text NOT NULL CHECK (char_length(actor_person_id) BETWEEN 1 AND 128),
  session_id         text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 200),
  task_id            text CHECK (char_length(task_id) <= 200),
  source             text NOT NULL CHECK (source = 'owner_tool'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, memory_space_id, suite_id, suite_version),
  -- En suite blir aldri lettere uten eierens uttrykkelige godkjenning.
  CHECK (jsonb_array_length(weakenings) = 0 OR weakening_approved)
);

-- jarvis-class: eval_runs ORG_OWNED
CREATE TABLE eval_runs (
  tenant_id           text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id     text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  run_id              text NOT NULL CHECK (run_id ~ '^evr_[0-9a-f]{32}$'),
  request_id          text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  suite_id            text NOT NULL,
  suite_version       integer NOT NULL,
  suite_digest        text NOT NULL CHECK (suite_digest ~ '^[0-9a-f]{64}$'),
  -- Bare `model` kjøres i dag; de andre artene er reservert slik at senere pakker utvider SAMME lab.
  subject_kind        text NOT NULL CHECK (subject_kind IN ('model', 'prompt', 'expert', 'change')),
  provider            text NOT NULL CHECK (provider ~ '^[a-z0-9_]{1,40}$'),
  model               text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
  locality            text NOT NULL CHECK (locality IN ('local', 'cloud')),
  paid                boolean NOT NULL,
  max_tokens          integer NOT NULL CHECK (max_tokens BETWEEN 1 AND 4096),
  run_cap_ore         integer CHECK (run_cap_ore >= 0),
  members             jsonb NOT NULL CHECK (jsonb_typeof(members) = 'array' AND jsonb_array_length(members) <= 5000),
  status              text NOT NULL CHECK (status IN ('running', 'partial', 'completed')),
  stop_reason         text CHECK (char_length(stop_reason) <= 100),
  outputs_revealed_at timestamptz,
  actor_person_id     text NOT NULL CHECK (char_length(actor_person_id) BETWEEN 1 AND 128),
  session_id          text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 200),
  task_id             text CHECK (char_length(task_id) <= 200),
  source              text NOT NULL CHECK (source = 'owner_tool'),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, memory_space_id, run_id),
  UNIQUE (tenant_id, memory_space_id, request_id),
  FOREIGN KEY (tenant_id, memory_space_id, suite_id, suite_version) REFERENCES eval_suite_versions (tenant_id, memory_space_id, suite_id, suite_version) ON DELETE CASCADE
);

-- jarvis-class: eval_results ORG_OWNED
CREATE TABLE eval_results (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id  text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  run_id           text NOT NULL,
  task_key         text NOT NULL,
  task_version     integer NOT NULL,
  status           text NOT NULL CHECK (status IN ('pass', 'fail', 'needs_human', 'error', 'skipped')),
  score            numeric(4, 3) CHECK (score BETWEEN 0 AND 1),
  error_code       text CHECK (error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  output           text CHECK (char_length(output) <= 20000),
  secret_in_output boolean NOT NULL DEFAULT false,
  latency_ms       integer NOT NULL CHECK (latency_ms >= 0),
  input_tokens     integer NOT NULL CHECK (input_tokens >= 0),
  output_tokens    integer NOT NULL CHECK (output_tokens >= 0),
  cost_ore         integer NOT NULL CHECK (cost_ore >= 0),
  cost_basis       text NOT NULL CHECK (cost_basis IN ('actual', 'estimate', 'none')),
  actor_person_id  text NOT NULL CHECK (char_length(actor_person_id) BETWEEN 1 AND 128),
  session_id       text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 200),
  task_id          text CHECK (char_length(task_id) <= 200),
  source           text NOT NULL CHECK (source = 'owner_tool'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, memory_space_id, run_id, task_key),
  FOREIGN KEY (tenant_id, memory_space_id, run_id) REFERENCES eval_runs (tenant_id, memory_space_id, run_id) ON DELETE CASCADE,
  CHECK ((status IN ('pass', 'fail')) = (score IS NOT NULL))
);

-- jarvis-class: eval_labels ORG_OWNED
CREATE TABLE eval_labels (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id  text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  label_id         text NOT NULL CHECK (label_id ~ '^evl_[0-9a-f]{32}$'),
  kind             text NOT NULL CHECK (kind IN ('reference_answer', 'assessment')),
  suite_id         text NOT NULL,
  task_key         text NOT NULL,
  task_version     integer NOT NULL,
  run_id           text,
  score            numeric(4, 3) CHECK (score BETWEEN 0 AND 1),
  answer           text CHECK (char_length(answer) BETWEEN 1 AND 8000),
  note             text CHECK (char_length(note) <= 1000),
  actor_person_id  text NOT NULL CHECK (char_length(actor_person_id) BETWEEN 1 AND 128),
  session_id       text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 200),
  task_id          text CHECK (char_length(task_id) <= 200),
  source           text NOT NULL CHECK (source = 'owner_tool'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, memory_space_id, label_id),
  FOREIGN KEY (tenant_id, memory_space_id, suite_id, task_key, task_version) REFERENCES eval_task_versions (tenant_id, memory_space_id, suite_id, task_key, task_version) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, memory_space_id, run_id, task_key) REFERENCES eval_results (tenant_id, memory_space_id, run_id, task_key) ON DELETE CASCADE,
  CHECK ((kind = 'assessment') = (run_id IS NOT NULL)),
  CHECK ((kind = 'assessment') = (score IS NOT NULL)),
  CHECK (kind <> 'reference_answer' OR answer IS NOT NULL)
);

-- jarvis-class: eval_comparisons ORG_OWNED
CREATE TABLE eval_comparisons (
  tenant_id         text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id   text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  comparison_id     text NOT NULL CHECK (comparison_id ~ '^evc_[0-9a-f]{32}$'),
  current_run_id    text NOT NULL,
  candidate_run_id  text NOT NULL,
  candidate_author  text NOT NULL CHECK (candidate_author IN ('owner', 'agent', 'external')),
  -- Frøet bestemmer hvilken side som vises som X/Y; det returneres aldri før dommen er skrevet.
  seed              text NOT NULL CHECK (seed ~ '^[0-9a-f]{32}$'),
  pairs             jsonb NOT NULL CHECK (jsonb_typeof(pairs) = 'array' AND jsonb_array_length(pairs) BETWEEN 1 AND 200),
  choices           jsonb CHECK (jsonb_typeof(choices) = 'array'),
  conclusion        text CHECK (conclusion IN ('pass', 'regression', 'rejected_security', 'needs_independent_evidence', 'insufficient_data')),
  summary           jsonb,
  note              text CHECK (char_length(note) <= 1000),
  judged_by         text CHECK (char_length(judged_by) <= 128),
  judged_at         timestamptz,
  actor_person_id   text NOT NULL CHECK (char_length(actor_person_id) BETWEEN 1 AND 128),
  session_id        text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 200),
  task_id           text CHECK (char_length(task_id) <= 200),
  source            text NOT NULL CHECK (source = 'owner_tool'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, memory_space_id, comparison_id),
  FOREIGN KEY (tenant_id, memory_space_id, current_run_id) REFERENCES eval_runs (tenant_id, memory_space_id, run_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, memory_space_id, candidate_run_id) REFERENCES eval_runs (tenant_id, memory_space_id, run_id) ON DELETE CASCADE,
  CHECK (current_run_id <> candidate_run_id),
  CHECK ((choices IS NULL) = (conclusion IS NULL)),
  CHECK ((choices IS NULL) = (judged_at IS NULL)),
  CHECK ((choices IS NULL) = (judged_by IS NULL))
);

-- jarvis-class: eval_spend ORG_OWNED
CREATE TABLE eval_spend (
  tenant_id       text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  run_id          text NOT NULL CHECK (run_id ~ '^evr_[0-9a-f]{32}$'),
  task_key        text NOT NULL CHECK (task_key ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'),
  attempt         integer NOT NULL CHECK (attempt BETWEEN 1 AND 1000),
  reserved_ore    integer NOT NULL CHECK (reserved_ore >= 0),
  -- NULL = utfallet er ukjent eller kallet pågår: reservasjonen regnes da som brukt.
  settled_ore     integer CHECK (settled_ore >= 0),
  spend_day       date NOT NULL,
  actor_person_id text NOT NULL CHECK (char_length(actor_person_id) BETWEEN 1 AND 128),
  session_id      text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 200),
  task_id         text CHECK (char_length(task_id) <= 200),
  source          text NOT NULL CHECK (source = 'owner_tool'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id, task_key, attempt)
);
CREATE INDEX eval_spend_day_idx ON eval_spend (tenant_id, spend_day);

-- jarvis-class: eval_budget_settings ORG_OWNED
CREATE TABLE eval_budget_settings (
  tenant_id       text NOT NULL REFERENCES tenants (tenant_id),
  setting_id      bigint GENERATED ALWAYS AS IDENTITY,
  memory_space_id text NOT NULL CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  per_run_ore     integer NOT NULL CHECK (per_run_ore BETWEEN 1 AND 10000000),
  per_day_ore     integer NOT NULL CHECK (per_day_ore BETWEEN 1 AND 100000000),
  actor_person_id text NOT NULL CHECK (char_length(actor_person_id) BETWEEN 1 AND 128),
  session_id      text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 200),
  task_id         text CHECK (char_length(task_id) <= 200),
  source          text NOT NULL CHECK (source = 'owner_tool'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, setting_id)
);

-- Overgangsvakter --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Kjøringer: bare status, stoppårsak, tidsstempel og «utfall vist» kan endres; `completed` er endelig; «utfall vist» settes én gang.
CREATE FUNCTION eval_runs_guard_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'stop_reason', 'updated_at', 'outputs_revealed_at']) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'stop_reason', 'updated_at', 'outputs_revealed_at']) THEN
    RAISE EXCEPTION 'eval_run_identity_is_immutable' USING ERRCODE = 'EV001';
  END IF;
  IF OLD.status = 'completed' AND NEW.status <> 'completed' THEN
    RAISE EXCEPTION 'eval_run_completed_is_final' USING ERRCODE = 'EV003';
  END IF;
  IF OLD.outputs_revealed_at IS NOT NULL AND NEW.outputs_revealed_at IS DISTINCT FROM OLD.outputs_revealed_at THEN
    RAISE EXCEPTION 'eval_run_reveal_is_final' USING ERRCODE = 'EV003';
  END IF;
  RETURN NEW;
END $$;

-- Sammenligninger: dommen (valg, konklusjon, sammendrag, merknad, hvem, når) skrives ÉN gang; alt annet er immutable.
CREATE FUNCTION eval_comparisons_guard_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.choices IS NOT NULL THEN
    RAISE EXCEPTION 'eval_verdict_is_final' USING ERRCODE = 'EV003';
  END IF;
  IF (pg_catalog.to_jsonb(NEW) - ARRAY['choices', 'conclusion', 'summary', 'note', 'judged_by', 'judged_at']) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['choices', 'conclusion', 'summary', 'note', 'judged_by', 'judged_at']) THEN
    RAISE EXCEPTION 'eval_comparison_identity_is_immutable' USING ERRCODE = 'EV001';
  END IF;
  RETURN NEW;
END $$;

-- Forbruk: kun oppgjøret kan skrives, én gang (NULL -> verdi).
CREATE FUNCTION eval_spend_guard_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (pg_catalog.to_jsonb(NEW) - 'settled_ore') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'settled_ore') OR OLD.settled_ore IS NOT NULL OR NEW.settled_ore IS NULL THEN
    RAISE EXCEPTION 'eval_spend_is_settled_once' USING ERRCODE = 'EV003';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER eval_task_versions_immutable BEFORE UPDATE ON eval_task_versions FOR EACH ROW EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_suite_versions_immutable BEFORE UPDATE ON eval_suite_versions FOR EACH ROW EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_results_immutable BEFORE UPDATE ON eval_results FOR EACH ROW EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_labels_immutable BEFORE UPDATE ON eval_labels FOR EACH ROW EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_budget_settings_immutable BEFORE UPDATE ON eval_budget_settings FOR EACH ROW EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_runs_update_guard BEFORE UPDATE ON eval_runs FOR EACH ROW EXECUTE FUNCTION eval_runs_guard_update();
CREATE TRIGGER eval_comparisons_update_guard BEFORE UPDATE ON eval_comparisons FOR EACH ROW EXECUTE FUNCTION eval_comparisons_guard_update();
CREATE TRIGGER eval_spend_update_guard BEFORE UPDATE ON eval_spend FOR EACH ROW EXECUTE FUNCTION eval_spend_guard_update();

CREATE TRIGGER eval_task_versions_delete_guard BEFORE DELETE ON eval_task_versions FOR EACH ROW EXECUTE FUNCTION eval_guard_delete();
CREATE TRIGGER eval_suite_versions_delete_guard BEFORE DELETE ON eval_suite_versions FOR EACH ROW EXECUTE FUNCTION eval_guard_delete();
CREATE TRIGGER eval_runs_delete_guard BEFORE DELETE ON eval_runs FOR EACH ROW EXECUTE FUNCTION eval_guard_delete();
CREATE TRIGGER eval_results_delete_guard BEFORE DELETE ON eval_results FOR EACH ROW EXECUTE FUNCTION eval_guard_delete();
CREATE TRIGGER eval_labels_delete_guard BEFORE DELETE ON eval_labels FOR EACH ROW EXECUTE FUNCTION eval_guard_delete();
CREATE TRIGGER eval_comparisons_delete_guard BEFORE DELETE ON eval_comparisons FOR EACH ROW EXECUTE FUNCTION eval_guard_delete();
CREATE TRIGGER eval_spend_delete_guard BEFORE DELETE ON eval_spend FOR EACH ROW EXECUTE FUNCTION eval_guard_delete();
CREATE TRIGGER eval_budget_settings_delete_guard BEFORE DELETE ON eval_budget_settings FOR EACH ROW EXECUTE FUNCTION eval_guard_delete();

CREATE TRIGGER eval_task_versions_no_truncate BEFORE TRUNCATE ON eval_task_versions FOR EACH STATEMENT EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_suite_versions_no_truncate BEFORE TRUNCATE ON eval_suite_versions FOR EACH STATEMENT EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_runs_no_truncate BEFORE TRUNCATE ON eval_runs FOR EACH STATEMENT EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_results_no_truncate BEFORE TRUNCATE ON eval_results FOR EACH STATEMENT EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_labels_no_truncate BEFORE TRUNCATE ON eval_labels FOR EACH STATEMENT EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_comparisons_no_truncate BEFORE TRUNCATE ON eval_comparisons FOR EACH STATEMENT EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_spend_no_truncate BEFORE TRUNCATE ON eval_spend FOR EACH STATEMENT EXECUTE FUNCTION eval_forbid_update();
CREATE TRIGGER eval_budget_settings_no_truncate BEFORE TRUNCATE ON eval_budget_settings FOR EACH STATEMENT EXECUTE FUNCTION eval_forbid_update();

-- RLS og rettigheter ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

ALTER TABLE eval_task_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_task_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_task_versions_tenant ON eval_task_versions USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY eval_task_versions_space ON eval_task_versions AS RESTRICTIVE USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ','))) WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE eval_suite_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_suite_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_suite_versions_tenant ON eval_suite_versions USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY eval_suite_versions_space ON eval_suite_versions AS RESTRICTIVE USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ','))) WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE eval_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_runs_tenant ON eval_runs USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY eval_runs_space ON eval_runs AS RESTRICTIVE USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ','))) WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE eval_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_results FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_results_tenant ON eval_results USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY eval_results_space ON eval_results AS RESTRICTIVE USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ','))) WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE eval_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_labels FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_labels_tenant ON eval_labels USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY eval_labels_space ON eval_labels AS RESTRICTIVE USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ','))) WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE eval_comparisons ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_comparisons FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_comparisons_tenant ON eval_comparisons USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY eval_comparisons_space ON eval_comparisons AS RESTRICTIVE USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ','))) WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

-- Forbruk og budsjett bærer rommet de ble skrevet fra (samme romvakt som resten, og per-rom-sletting tar dem). Døgntaket og eierens tak gjelder på tvers av rom: skriveren leser disse to (kun tall og id-er) med alle labrommene i konteksten.
ALTER TABLE eval_spend ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_spend FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_spend_tenant ON eval_spend USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY eval_spend_space ON eval_spend AS RESTRICTIVE USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ','))) WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE eval_budget_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_budget_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_budget_settings_tenant ON eval_budget_settings USING (tenant_id = current_setting('jarvis.tenant_id', true)) WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY eval_budget_settings_space ON eval_budget_settings AS RESTRICTIVE USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ','))) WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

GRANT SELECT, INSERT, DELETE ON eval_task_versions, eval_suite_versions, eval_runs, eval_results, eval_labels, eval_comparisons, eval_spend, eval_budget_settings TO jarvis_app;
GRANT UPDATE (status, stop_reason, updated_at, outputs_revealed_at) ON eval_runs TO jarvis_app;
GRANT UPDATE (choices, conclusion, summary, note, judged_by, judged_at) ON eval_comparisons TO jarvis_app;
GRANT UPDATE (settled_ore) ON eval_spend TO jarvis_app;

REVOKE ALL ON FUNCTION eval_forbid_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION eval_guard_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION eval_runs_guard_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION eval_comparisons_guard_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION eval_spend_guard_update() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eval_forbid_update(), eval_guard_delete(), eval_runs_guard_update(), eval_comparisons_guard_update(), eval_spend_guard_update() TO jarvis_app;
