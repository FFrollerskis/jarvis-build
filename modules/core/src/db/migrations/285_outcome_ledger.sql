-- WP-EV11 (HF2 EV-11, PCF-6-10): UTFALLS- OG EVIDENSLAGER. En beslutning -> en handling -> en MÅLT observasjon, med forhåndsregistrert eksperimentdesign.
-- DORMANT: tabellene er tomme med mindre JARVIS_EV_OUTCOME_LEDGER=on (apps/api). Lageret er EVIDENS, aldri myndighet: ingenting her gir en rettighet, et autonominivå, et budsjett eller en modellvei (D-397).
--
-- D-64 (Core-vs-Adapter): Jarvis eier hele den kanoniske modellen (JARVIS_CANONICAL). Annonseplattformer og andre kilder er EXTERNAL_CANONICAL kilder bak porter; ingen leverandør, ingen kjerneavhengighet.
--
-- Fire ORG_OWNED-tabeller (`modules/outcome-ledger` er eneste skriver/leser; skrivesiden er egen inngang `/writer`):
--   * `outcome_ledger_experiments`: FORHÅNDSREGISTRERT design (metode, kontroll-/behandlingsarmer, andel, minste utvalg per arm, primærmetrikk, forventet retning, vindu). Statusen går bare FREMOVER
--     (registered -> running -> closed|aborted); hver annen endring avvises av trigger.
--   * `outcome_ledger_decisions`: hva som ble besluttet og hva som var kjent da (`decided_at`), med forventet metrikk/retning/vindu. `recorded_at` settes av DB-klokka (trigger), aldri av kalleren.
--   * `outcome_ledger_actions`: beslutning -> handlingspeker (en `EventPayloadRef`), tid og status.
--   * `outcome_ledger_observations`: MÅLT utfall: oppsummerte tall per arm, vindu, målekilde-PEKER, `source_trust` (bare deterministic/owner_confirmed), verifikator, utfallstilstand (HF6s `CI_OUTCOME_STATES`),
--     datakvalitet, konfundere (lukkede koder), metode og kausal tillit. Påstanden (`improved` o.l.) lagres ALDRI: den utledes ved lesing av påstandsvakten i modulen.
--
-- Ingen fritekst: hvert tekstfelt har et låst format (ID-alfabetet, slug, digest, lukket liste). Ingen hash-kjede (en kjede ville blokkert sletting: eieren kan kreve sletting via erasure, og oppbevaringen sletter gamle trær).
-- Rader er IMMUTABLE (BEFORE UPDATE-trigger); slettes kun via erasure (`modules/erasure/src/plan.ts`) og oppbevaringsjobben (`modules/outcome-ledger/src/retention.ts`). `jarvis_app` har aldri TRUNCATE/REFERENCES/TRIGGER.
-- Alle rader er merket (CLAUDE.md regel 4): tenant, memory space, aktør (`actor_person_id`, ingen FK: en systemaktør er gyldig), kilde, `task_id`/`session_id` (UTEN FK: en økts- eller oppgavesletting skal aldri blokkeres).
-- Barn har SAMMENSATTE FK-er (tenant_id, memory_space_id, ...): et barn kan aldri ligge i en annen tenant eller et annet rom enn forelderen. `health` og `guest` kan aldri læres av (CHECK + `space_not_learnable` i skriveren).
-- RLS: ENABLE + FORCE, tenant-policy (USING + WITH CHECK) og RESTRICTIVE `_space`-policy (mønster 113/139).
-- Idempotens: UNIQUE (tenant_id, memory_space_id, idempotency_key): nøkkelen er per ROM, så et rom aldri kan avsløre at en nøkkel finnes i et annet rom (ingen eksistensorakel på tvers av rom).
--
-- WP-SHADOW1: HVER funksjon under bærer `SET search_path = pg_catalog, public, pg_temp` selv, og tabellene leses fullt kvalifisert (`public.`; en TEMP-tabell kan ikke skygge dem).
-- Feilkoder fra triggerne (SQLSTATE): OL001 = rad kan ikke endres/avkortes, OL002 = status kan bare gå fremover, OL003 = barnet strider mot forelderens design (arm/metode).
-- Rollback: forover-only. Eldre kode ignorerer tabellene; ingenting leser dem uten modulen, som ikke er koblet til noen kjøretid uten flagget.

-- Hjelpefunksjoner ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Er alle elementene i listen satt og ulike? (CHECK kan ikke bruke subspørring; en funksjon kan.)
CREATE FUNCTION outcome_ledger_all_distinct(p_values text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p_values IS NOT NULL
     AND array_position(p_values, NULL) IS NULL
     AND cardinality(p_values) = (SELECT count(DISTINCT v) FROM unnest(p_values) AS v)
$$;

-- jarvis-class: outcome_ledger_experiments ORG_OWNED
CREATE TABLE outcome_ledger_experiments (
  id                  text PRIMARY KEY,
  tenant_id           text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id     text NOT NULL,
  actor_person_id     text NOT NULL,
  source              text NOT NULL,
  task_id             text NOT NULL,
  session_id          text NOT NULL,
  idempotency_key     text NOT NULL,
  content_digest      text NOT NULL,
  domain              text NOT NULL,
  method              text NOT NULL,
  control_arm_key     text NOT NULL,
  treatment_arm_keys  text[] NOT NULL,
  -- Andelen enheter som blir i kontroll-/holdout-armen, i basispoeng; resten deles likt på behandlingsarmene (`assignArm`).
  control_share_bp    integer NOT NULL,
  min_sample_per_arm  integer NOT NULL,
  primary_metric_key  text NOT NULL,
  primary_metric_kind text NOT NULL,
  expected_direction  text NOT NULL,
  window_start        timestamptz NOT NULL,
  window_end          timestamptz NOT NULL,
  -- Når designet ble registrert (DB-klokka som standard; en deterministisk produsent kan oppgi kildens eget registreringstidspunkt, aldri senere enn `recorded_at`).
  registered_at       timestamptz NOT NULL DEFAULT now(),
  status              text NOT NULL,
  status_changed_at   timestamptz,
  recorded_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outcome_ledger_experiments_scope_uq UNIQUE (tenant_id, memory_space_id, id),
  CONSTRAINT outcome_ledger_experiments_idem_uq UNIQUE (tenant_id, memory_space_id, idempotency_key),
  CONSTRAINT outcome_ledger_experiments_id_ck CHECK (id ~ '^oex_[0-9a-f]{32}$'),
  CONSTRAINT outcome_ledger_experiments_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  CONSTRAINT outcome_ledger_experiments_actor_ck CHECK (actor_person_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_experiments_source_ck CHECK (source ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_experiments_task_ck CHECK (task_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_experiments_session_ck CHECK (session_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_experiments_idem_ck CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_experiments_digest_ck CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT outcome_ledger_experiments_domain_ck CHECK (domain IN ('ads', 'sales', 'coding', 'models', 'voice', 'personal')),
  CONSTRAINT outcome_ledger_experiments_method_ck CHECK (method IN ('ab_test', 'holdout', 'control_period')),
  CONSTRAINT outcome_ledger_experiments_control_arm_ck CHECK (control_arm_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_experiments_arms_ck CHECK (
    cardinality(treatment_arm_keys) BETWEEN 1 AND 8
    AND array_to_string(treatment_arm_keys, ',') ~ '^[a-z][a-z0-9_.-]{1,63}(,[a-z][a-z0-9_.-]{1,63}){0,7}$'
    AND outcome_ledger_all_distinct(treatment_arm_keys)
    AND NOT (control_arm_key = ANY (treatment_arm_keys))
  ),
  CONSTRAINT outcome_ledger_experiments_share_ck CHECK (control_share_bp BETWEEN 1 AND 9999),
  -- Et holdout holder tilbake et MINDRETALL: kontrollandelen er høyst 50 % (5000 basispoeng).
  CONSTRAINT outcome_ledger_experiments_holdout_share_ck CHECK (method <> 'holdout' OR control_share_bp <= 5000),
  CONSTRAINT outcome_ledger_experiments_min_sample_ck CHECK (min_sample_per_arm BETWEEN 30 AND 1000000000),
  CONSTRAINT outcome_ledger_experiments_metric_ck CHECK (primary_metric_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_experiments_metric_kind_ck CHECK (primary_metric_kind IN ('proportion', 'mean', 'ratio_of_sums')),
  CONSTRAINT outcome_ledger_experiments_direction_ck CHECK (expected_direction IN ('increase', 'decrease')),
  CONSTRAINT outcome_ledger_experiments_window_ck CHECK (window_end > window_start),
  -- Et målevindu er høyst 366 døgn (ett år og en skuddag).
  CONSTRAINT outcome_ledger_experiments_window_span_ck CHECK (window_end - window_start <= interval '366 days'),
  CONSTRAINT outcome_ledger_experiments_registered_ck CHECK (registered_at <= recorded_at),
  -- Ikke eldre enn 4016 døgn før lagringen (høyeste oppbevaring 3650 + høyeste vindu 366): stopper år 2000, ikke bakdatering innenfor gulvet (det gjør kildebindingen under).
  CONSTRAINT outcome_ledger_experiments_registered_floor_ck CHECK (recorded_at - registered_at <= interval '4016 days'),
  -- Bare vekst-projektoren kan oppgi `registered_at` (kildens eget tidspunkt); alle andre kilder er registrert når raden lagres (triggeren `outcome_ledger_stamp` setter det).
  CONSTRAINT outcome_ledger_experiments_registered_source_ck CHECK (source = 'growth_experiment_projector' OR registered_at = recorded_at),
  CONSTRAINT outcome_ledger_experiments_status_ck CHECK (status IN ('registered', 'running', 'closed', 'aborted'))
);
CREATE INDEX outcome_ledger_experiments_cursor_idx ON outcome_ledger_experiments (tenant_id, memory_space_id, recorded_at, id);
CREATE INDEX outcome_ledger_experiments_actor_idx ON outcome_ledger_experiments (tenant_id, memory_space_id, actor_person_id);

-- jarvis-class: outcome_ledger_decisions ORG_OWNED
CREATE TABLE outcome_ledger_decisions (
  id                   text PRIMARY KEY,
  tenant_id            text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id      text NOT NULL,
  actor_person_id      text NOT NULL,
  source               text NOT NULL,
  task_id              text NOT NULL,
  session_id           text NOT NULL,
  idempotency_key      text NOT NULL,
  content_digest       text NOT NULL,
  domain               text NOT NULL,
  decision_kind        text NOT NULL,
  strategy_key         text NOT NULL,
  -- Subjektet som slug-type + id: en PEKER, aldri et navn.
  subject_kind         text NOT NULL,
  subject_id           text NOT NULL,
  risk_class           text NOT NULL,
  expected_metric_key  text NOT NULL,
  expected_direction   text NOT NULL,
  expected_window_days integer NOT NULL,
  -- Eksperiment og arm kommer sammen. En holdout-arm er et REGISTRERT valg om IKKE å handle.
  experiment_id        text,
  arm                  text,
  -- Det som var kjent da beslutningen ble tatt; `recorded_at` er DB-klokka (trigger).
  decided_at           timestamptz NOT NULL,
  recorded_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outcome_ledger_decisions_scope_uq UNIQUE (tenant_id, memory_space_id, id),
  -- Mål for observasjonenes FK som binder en observasjon til beslutningens EGET eksperiment.
  CONSTRAINT outcome_ledger_decisions_scope_experiment_uq UNIQUE (tenant_id, memory_space_id, id, experiment_id),
  CONSTRAINT outcome_ledger_decisions_idem_uq UNIQUE (tenant_id, memory_space_id, idempotency_key),
  CONSTRAINT outcome_ledger_decisions_experiment_fk FOREIGN KEY (tenant_id, memory_space_id, experiment_id) REFERENCES outcome_ledger_experiments (tenant_id, memory_space_id, id),
  CONSTRAINT outcome_ledger_decisions_id_ck CHECK (id ~ '^odc_[0-9a-f]{32}$'),
  CONSTRAINT outcome_ledger_decisions_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  CONSTRAINT outcome_ledger_decisions_actor_ck CHECK (actor_person_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_decisions_source_ck CHECK (source ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_decisions_task_ck CHECK (task_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_decisions_session_ck CHECK (session_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_decisions_idem_ck CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_decisions_digest_ck CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT outcome_ledger_decisions_domain_ck CHECK (domain IN ('ads', 'sales', 'coding', 'models', 'voice', 'personal')),
  CONSTRAINT outcome_ledger_decisions_kind_ck CHECK (decision_kind ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_decisions_strategy_ck CHECK (strategy_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_decisions_subject_kind_ck CHECK (subject_kind ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_decisions_subject_id_ck CHECK (subject_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_decisions_risk_ck CHECK (risk_class IN ('A', 'B', 'C', 'D')),
  CONSTRAINT outcome_ledger_decisions_metric_ck CHECK (expected_metric_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_decisions_direction_ck CHECK (expected_direction IN ('increase', 'decrease')),
  CONSTRAINT outcome_ledger_decisions_window_ck CHECK (expected_window_days BETWEEN 1 AND 366),
  CONSTRAINT outcome_ledger_decisions_arm_ck CHECK ((experiment_id IS NULL) = (arm IS NULL) AND (arm IS NULL OR arm ~ '^[a-z][a-z0-9_.-]{1,63}$')),
  CONSTRAINT outcome_ledger_decisions_decided_ck CHECK (decided_at - recorded_at <= interval '5 minutes'),
  -- Ikke eldre enn 4016 døgn før lagringen (samme gulv som `registered_at`).
  CONSTRAINT outcome_ledger_decisions_decided_floor_ck CHECK (recorded_at - decided_at <= interval '4016 days')
);
CREATE INDEX outcome_ledger_decisions_cursor_idx ON outcome_ledger_decisions (tenant_id, memory_space_id, recorded_at, id);
CREATE INDEX outcome_ledger_decisions_strategy_idx ON outcome_ledger_decisions (tenant_id, memory_space_id, domain, decision_kind, strategy_key);
CREATE INDEX outcome_ledger_decisions_experiment_idx ON outcome_ledger_decisions (tenant_id, memory_space_id, experiment_id);
CREATE INDEX outcome_ledger_decisions_actor_idx ON outcome_ledger_decisions (tenant_id, memory_space_id, actor_person_id);

-- jarvis-class: outcome_ledger_actions ORG_OWNED
CREATE TABLE outcome_ledger_actions (
  id               text PRIMARY KEY,
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id  text NOT NULL,
  actor_person_id  text NOT NULL,
  source           text NOT NULL,
  task_id          text NOT NULL,
  session_id       text NOT NULL,
  idempotency_key  text NOT NULL,
  content_digest   text NOT NULL,
  decision_id      text NOT NULL,
  -- Handlingen som PEKER (`EventPayloadRef`): slag fra den lukkede listen + id. Aldri innhold.
  action_ref_kind  text NOT NULL,
  action_ref_id    text NOT NULL,
  status           text NOT NULL,
  acted_at         timestamptz NOT NULL,
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outcome_ledger_actions_scope_uq UNIQUE (tenant_id, memory_space_id, id),
  CONSTRAINT outcome_ledger_actions_idem_uq UNIQUE (tenant_id, memory_space_id, idempotency_key),
  CONSTRAINT outcome_ledger_actions_decision_fk FOREIGN KEY (tenant_id, memory_space_id, decision_id) REFERENCES outcome_ledger_decisions (tenant_id, memory_space_id, id),
  CONSTRAINT outcome_ledger_actions_id_ck CHECK (id ~ '^oac_[0-9a-f]{32}$'),
  CONSTRAINT outcome_ledger_actions_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  CONSTRAINT outcome_ledger_actions_actor_ck CHECK (actor_person_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_actions_source_ck CHECK (source ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_actions_task_ck CHECK (task_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_actions_session_ck CHECK (session_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_actions_idem_ck CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_actions_digest_ck CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT outcome_ledger_actions_decision_ck CHECK (decision_id ~ '^odc_[0-9a-f]{32}$'),
  CONSTRAINT outcome_ledger_actions_ref_kind_ck CHECK (action_ref_kind IN ('audit_event', 'tool_execution', 'policy_decision', 'task', 'session', 'message', 'incident', 'experience', 'artifact', 'evidence', 'event')),
  CONSTRAINT outcome_ledger_actions_ref_id_ck CHECK (action_ref_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_actions_status_ck CHECK (status IN ('planned', 'executed', 'skipped', 'failed'))
);
CREATE INDEX outcome_ledger_actions_cursor_idx ON outcome_ledger_actions (tenant_id, memory_space_id, recorded_at, id);
CREATE INDEX outcome_ledger_actions_decision_idx ON outcome_ledger_actions (tenant_id, memory_space_id, decision_id);
CREATE INDEX outcome_ledger_actions_actor_idx ON outcome_ledger_actions (tenant_id, memory_space_id, actor_person_id);

-- jarvis-class: outcome_ledger_observations ORG_OWNED
CREATE TABLE outcome_ledger_observations (
  id                      text PRIMARY KEY,
  tenant_id               text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id         text NOT NULL,
  actor_person_id         text NOT NULL,
  source                  text NOT NULL,
  task_id                 text NOT NULL,
  session_id              text NOT NULL,
  idempotency_key         text NOT NULL,
  content_digest          text NOT NULL,
  decision_id             text NOT NULL,
  experiment_id           text,
  arm_key                 text,
  metric_key              text NOT NULL,
  metric_kind             text NOT NULL,
  -- Oppsummerte tall per arm. proportion: `*_value` = antall treff (heltall 0..n); mean: `*_value` = snitt og `*_spread` = utvalgsstandardavvik; ratio_of_sums: `*_value` = forholdstallet (ikke støttet av estimatoren).
  treatment_n             bigint NOT NULL,
  treatment_value         double precision NOT NULL,
  treatment_spread        double precision,
  control_n               bigint,
  control_value           double precision,
  control_spread          double precision,
  window_start            timestamptz NOT NULL,
  window_end              timestamptz NOT NULL,
  -- Målekilden som PEKER (slug-type + id). Kildens eget dom er en peker, aldri sannhet.
  measurement_source_kind text NOT NULL,
  measurement_source_id   text NOT NULL,
  source_trust            text NOT NULL,
  verifier_kind           text NOT NULL,
  verifier_ref            text,
  outcome_state           text NOT NULL,
  data_quality            text NOT NULL,
  confounders             text[] NOT NULL DEFAULT '{}'::text[],
  method                  text NOT NULL,
  -- Øyeblikksbilde ved registrering (skriveren utleder den; en produsent kan ikke oppgi den). Gjeldende, autoritativ tillit utledes ved lesing.
  causal_confidence       text NOT NULL,
  supersedes              text,
  recorded_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outcome_ledger_observations_scope_uq UNIQUE (tenant_id, memory_space_id, id),
  -- Mål for `supersedes`: en erstattet observasjon ligger ALLTID i samme beslutningstre (sletting per tre kan aldri kutte en kjede).
  CONSTRAINT outcome_ledger_observations_scope_decision_uq UNIQUE (tenant_id, memory_space_id, decision_id, id),
  CONSTRAINT outcome_ledger_observations_idem_uq UNIQUE (tenant_id, memory_space_id, idempotency_key),
  CONSTRAINT outcome_ledger_observations_decision_fk FOREIGN KEY (tenant_id, memory_space_id, decision_id) REFERENCES outcome_ledger_decisions (tenant_id, memory_space_id, id),
  CONSTRAINT outcome_ledger_observations_decision_experiment_fk FOREIGN KEY (tenant_id, memory_space_id, decision_id, experiment_id) REFERENCES outcome_ledger_decisions (tenant_id, memory_space_id, id, experiment_id),
  CONSTRAINT outcome_ledger_observations_supersedes_fk FOREIGN KEY (tenant_id, memory_space_id, decision_id, supersedes) REFERENCES outcome_ledger_observations (tenant_id, memory_space_id, decision_id, id),
  CONSTRAINT outcome_ledger_observations_id_ck CHECK (id ~ '^oob_[0-9a-f]{32}$'),
  CONSTRAINT outcome_ledger_observations_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  CONSTRAINT outcome_ledger_observations_actor_ck CHECK (actor_person_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_observations_source_ck CHECK (source ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_observations_task_ck CHECK (task_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_observations_session_ck CHECK (session_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_observations_idem_ck CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_observations_digest_ck CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT outcome_ledger_observations_decision_ck CHECK (decision_id ~ '^odc_[0-9a-f]{32}$'),
  CONSTRAINT outcome_ledger_observations_design_ck CHECK ((experiment_id IS NULL) = (arm_key IS NULL) AND (arm_key IS NULL OR arm_key ~ '^[a-z][a-z0-9_.-]{1,63}$')),
  CONSTRAINT outcome_ledger_observations_metric_ck CHECK (metric_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_observations_metric_kind_ck CHECK (metric_kind IN ('proportion', 'mean', 'ratio_of_sums')),
  CONSTRAINT outcome_ledger_observations_n_ck CHECK (treatment_n >= 0 AND (control_n IS NULL OR control_n >= 0)),
  -- Endelige tall (NaN er større enn alt i Postgres, så `< Infinity` avviser både NaN og uendelig).
  CONSTRAINT outcome_ledger_observations_finite_ck CHECK (
    treatment_value > '-Infinity'::double precision AND treatment_value < 'Infinity'::double precision
    AND (treatment_spread IS NULL OR (treatment_spread >= 0 AND treatment_spread < 'Infinity'::double precision))
    AND (control_value IS NULL OR (control_value > '-Infinity'::double precision AND control_value < 'Infinity'::double precision))
    AND (control_spread IS NULL OR (control_spread >= 0 AND control_spread < 'Infinity'::double precision))
  ),
  CONSTRAINT outcome_ledger_observations_control_shape_ck CHECK ((control_n IS NULL) = (control_value IS NULL) AND (control_spread IS NULL OR control_n IS NOT NULL)),
  CONSTRAINT outcome_ledger_observations_proportion_ck CHECK (
    metric_kind <> 'proportion'
    OR (treatment_value = floor(treatment_value) AND treatment_value >= 0 AND treatment_value <= treatment_n AND treatment_spread IS NULL
        AND (control_n IS NULL OR (control_value = floor(control_value) AND control_value >= 0 AND control_value <= control_n AND control_spread IS NULL)))
  ),
  CONSTRAINT outcome_ledger_observations_mean_ck CHECK (
    metric_kind <> 'mean' OR (treatment_spread IS NOT NULL AND (control_n IS NULL OR control_spread IS NOT NULL))
  ),
  CONSTRAINT outcome_ledger_observations_ratio_ck CHECK (
    metric_kind <> 'ratio_of_sums'
    OR (treatment_value >= 0 AND treatment_spread IS NULL AND (control_n IS NULL OR (control_value >= 0 AND control_spread IS NULL)))
  ),
  CONSTRAINT outcome_ledger_observations_window_ck CHECK (window_end > window_start),
  -- Målevinduet er OVER når raden lagres (`recorded_at` er DB-klokka): en observasjon av en periode som ikke er ferdig er ikke en måling. Og høyst 366 døgn bredt.
  CONSTRAINT outcome_ledger_observations_window_recorded_ck CHECK (window_end <= recorded_at),
  CONSTRAINT outcome_ledger_observations_window_span_ck CHECK (window_end - window_start <= interval '366 days'),
  CONSTRAINT outcome_ledger_observations_source_kind_ck CHECK (measurement_source_kind ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  CONSTRAINT outcome_ledger_observations_source_id_ck CHECK (measurement_source_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT outcome_ledger_observations_trust_ck CHECK (source_trust IN ('deterministic', 'owner_confirmed')),
  -- Eierens inngang er aldri maskinavgjort: tillit og verifikator er eierens. Maskinavgjort tillit (`deterministic`/`rule`) har bare vekst-projektoren (skriveporten binder det til kilden; dette er beltet).
  CONSTRAINT outcome_ledger_observations_owner_source_ck CHECK (source <> 'owner_confirmed_entry' OR (source_trust = 'owner_confirmed' AND verifier_kind = 'owner')),
  CONSTRAINT outcome_ledger_observations_verifier_ck CHECK (verifier_kind IN ('rule', 'owner') AND (verifier_ref IS NULL OR verifier_ref ~ '^[A-Za-z0-9._:-]{1,128}$')),
  CONSTRAINT outcome_ledger_observations_state_ck CHECK (outcome_state IN ('SUCCESS', 'FAILED', 'PARTIAL', 'UNKNOWN', 'ABORTED')),
  CONSTRAINT outcome_ledger_observations_quality_ck CHECK (data_quality IN ('ok', 'degraded', 'unknown')),
  CONSTRAINT outcome_ledger_observations_confounders_ck CHECK (
    cardinality(confounders) <= 8
    AND confounders <@ ARRAY['seasonality', 'concurrent_change', 'traffic_mix_shift', 'budget_change', 'tracking_change', 'external_event', 'novelty_effect', 'selection_bias', 'data_gap']::text[]
    AND outcome_ledger_all_distinct(confounders)
  ),
  CONSTRAINT outcome_ledger_observations_method_ck CHECK (method IN ('ab_test', 'holdout', 'control_period', 'none')),
  CONSTRAINT outcome_ledger_observations_confidence_ck CHECK (causal_confidence IN ('none', 'low', 'medium', 'high')),
  -- Uten kontrollert metode er tilliten aldri over `low`; ab_test/holdout krever eksperiment og arm.
  CONSTRAINT outcome_ledger_observations_uncontrolled_ck CHECK (method IN ('ab_test', 'holdout') OR causal_confidence IN ('none', 'low')),
  CONSTRAINT outcome_ledger_observations_controlled_design_ck CHECK (method NOT IN ('ab_test', 'holdout') OR (experiment_id IS NOT NULL AND arm_key IS NOT NULL)),
  -- `medium`/`high` krever kontrollert metode, deterministisk kilde, ok datakvalitet og en kontrollarm med tall.
  CONSTRAINT outcome_ledger_observations_confidence_floor_ck CHECK (
    causal_confidence NOT IN ('medium', 'high')
    OR (method IN ('ab_test', 'holdout') AND source_trust = 'deterministic' AND data_quality = 'ok' AND control_n IS NOT NULL)
  ),
  CONSTRAINT outcome_ledger_observations_supersedes_ck CHECK (supersedes IS NULL OR (supersedes ~ '^oob_[0-9a-f]{32}$' AND supersedes <> id))
);
CREATE INDEX outcome_ledger_observations_cursor_idx ON outcome_ledger_observations (tenant_id, memory_space_id, recorded_at, id);
CREATE INDEX outcome_ledger_observations_decision_idx ON outcome_ledger_observations (tenant_id, memory_space_id, decision_id);
CREATE INDEX outcome_ledger_observations_supersedes_idx ON outcome_ledger_observations (tenant_id, memory_space_id, supersedes);
CREATE INDEX outcome_ledger_observations_actor_idx ON outcome_ledger_observations (tenant_id, memory_space_id, actor_person_id);

-- Triggere --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- `recorded_at` settes ALLTID av DB-klokka (aldri av kalleren): en skriver kan ikke bakdatere hvilken rekkefølge raden ble lagt inn i.
-- Et eksperiment fra en annen kilde enn vekst-projektoren er registrert NÅR det lagres: en oppgitt `registered_at` overstyres (samme regel som for `recorded_at`; CHECK `registered_source_ck` er beltet).
CREATE FUNCTION outcome_ledger_stamp() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.recorded_at := clock_timestamp();
  IF TG_TABLE_NAME = 'outcome_ledger_experiments' AND NEW.source IS DISTINCT FROM 'growth_experiment_projector' THEN
    NEW.registered_at := NEW.recorded_at;
  END IF;
  RETURN NEW;
END;
$$;

-- Immutable: ingen endring, og ingen TRUNCATE (sletting skjer bare via erasure og oppbevaringsjobben).
CREATE FUNCTION outcome_ledger_forbid_change() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'outcome_ledger_immutable: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = 'OL001';
END;
$$;

-- Eksperimenter: BARE `status` fremover (rang registered 0 < running 1 < closed = aborted 2). `status_changed_at` settes av DB-klokka.
CREATE FUNCTION outcome_ledger_experiments_guard_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  old_rank integer;
  new_rank integer;
BEGIN
  IF (to_jsonb(NEW) - 'status' - 'status_changed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'status_changed_at') THEN
    RAISE EXCEPTION 'outcome_ledger_immutable: % tillater bare statusendring', TG_TABLE_NAME USING ERRCODE = 'OL001';
  END IF;
  old_rank := CASE OLD.status WHEN 'registered' THEN 0 WHEN 'running' THEN 1 ELSE 2 END;
  new_rank := CASE NEW.status WHEN 'registered' THEN 0 WHEN 'running' THEN 1 ELSE 2 END;
  IF new_rank <= old_rank THEN
    RAISE EXCEPTION 'outcome_ledger_status_not_forward: % -> %', OLD.status, NEW.status USING ERRCODE = 'OL002';
  END IF;
  NEW.status_changed_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- Beslutning: armen må være kontrollarmen eller en behandlingsarm i eksperimentet.
CREATE FUNCTION outcome_ledger_decisions_guard_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e public.outcome_ledger_experiments%ROWTYPE;
BEGIN
  IF NEW.experiment_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO e FROM public.outcome_ledger_experiments x WHERE x.tenant_id = NEW.tenant_id AND x.memory_space_id = NEW.memory_space_id AND x.id = NEW.experiment_id;
  IF NOT FOUND THEN
    RETURN NEW; -- FK-en melder den manglende forelderen.
  END IF;
  IF NOT (NEW.arm = e.control_arm_key OR NEW.arm = ANY (e.treatment_arm_keys)) THEN
    RAISE EXCEPTION 'outcome_ledger_arm_not_in_design: beslutningens arm finnes ikke i eksperimentet' USING ERRCODE = 'OL003';
  END IF;
  RETURN NEW;
END;
$$;

-- Observasjon: armen er beslutningens arm og en BEHANDLINGSarm; metoden er eksperimentets metode. En erstatning (`supersedes`) er en NY MÅLING av det samme (F-A7/L2): samme metrikk (nøkkel og slag), samme målevindu (start; slutten kan være
-- en senere avlesning), samme målekilde-type og samme skriver. Samme beslutning (og dermed samme arm og eksperiment) binder FK-en og armvakten; en erstattet rad i en ANNEN beslutning lar FK-en melde (23503). Slik kan en annen skriver,
-- en annen metrikk eller et annet vindu aldri fjerne en negativ observasjon fra historikken; den samme skriveren kan fortsatt rette sin egen måling.
CREATE FUNCTION outcome_ledger_observations_guard_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  d public.outcome_ledger_decisions%ROWTYPE;
  e public.outcome_ledger_experiments%ROWTYPE;
  o public.outcome_ledger_observations%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.outcome_ledger_decisions x WHERE x.tenant_id = NEW.tenant_id AND x.memory_space_id = NEW.memory_space_id AND x.id = NEW.decision_id;
  IF NOT FOUND THEN
    RETURN NEW; -- FK-en melder den manglende forelderen.
  END IF;
  IF NEW.arm_key IS DISTINCT FROM d.arm THEN
    RAISE EXCEPTION 'outcome_ledger_arm_not_in_design: observasjonens arm er ikke beslutningens arm' USING ERRCODE = 'OL003';
  END IF;
  IF NEW.experiment_id IS NOT NULL THEN
    SELECT * INTO e FROM public.outcome_ledger_experiments x WHERE x.tenant_id = NEW.tenant_id AND x.memory_space_id = NEW.memory_space_id AND x.id = NEW.experiment_id;
    IF FOUND THEN
      IF NOT (NEW.arm_key = ANY (e.treatment_arm_keys)) OR NEW.method <> e.method THEN
        RAISE EXCEPTION 'outcome_ledger_arm_not_in_design: observasjonen strider mot eksperimentets arm eller metode' USING ERRCODE = 'OL003';
      END IF;
    END IF;
  END IF;
  IF NEW.supersedes IS NOT NULL THEN
    SELECT * INTO o FROM public.outcome_ledger_observations x WHERE x.tenant_id = NEW.tenant_id AND x.memory_space_id = NEW.memory_space_id AND x.id = NEW.supersedes AND x.decision_id = NEW.decision_id;
    IF FOUND AND (o.metric_key <> NEW.metric_key OR o.metric_kind <> NEW.metric_kind OR o.window_start <> NEW.window_start OR o.measurement_source_kind <> NEW.measurement_source_kind OR o.actor_person_id <> NEW.actor_person_id) THEN
      RAISE EXCEPTION 'outcome_ledger_supersedes_mismatch: en erstatning må være en ny måling av det samme (metrikk, vindu, målekilde og skriver)' USING ERRCODE = 'OL003';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER outcome_ledger_experiments_stamp BEFORE INSERT ON outcome_ledger_experiments FOR EACH ROW EXECUTE FUNCTION outcome_ledger_stamp();
CREATE TRIGGER outcome_ledger_decisions_stamp BEFORE INSERT ON outcome_ledger_decisions FOR EACH ROW EXECUTE FUNCTION outcome_ledger_stamp();
CREATE TRIGGER outcome_ledger_actions_stamp BEFORE INSERT ON outcome_ledger_actions FOR EACH ROW EXECUTE FUNCTION outcome_ledger_stamp();
CREATE TRIGGER outcome_ledger_observations_stamp BEFORE INSERT ON outcome_ledger_observations FOR EACH ROW EXECUTE FUNCTION outcome_ledger_stamp();
CREATE TRIGGER outcome_ledger_decisions_guard BEFORE INSERT ON outcome_ledger_decisions FOR EACH ROW EXECUTE FUNCTION outcome_ledger_decisions_guard_insert();
CREATE TRIGGER outcome_ledger_observations_guard BEFORE INSERT ON outcome_ledger_observations FOR EACH ROW EXECUTE FUNCTION outcome_ledger_observations_guard_insert();
CREATE TRIGGER outcome_ledger_experiments_guard_update BEFORE UPDATE ON outcome_ledger_experiments FOR EACH ROW EXECUTE FUNCTION outcome_ledger_experiments_guard_update();
CREATE TRIGGER outcome_ledger_decisions_no_update BEFORE UPDATE ON outcome_ledger_decisions FOR EACH ROW EXECUTE FUNCTION outcome_ledger_forbid_change();
CREATE TRIGGER outcome_ledger_actions_no_update BEFORE UPDATE ON outcome_ledger_actions FOR EACH ROW EXECUTE FUNCTION outcome_ledger_forbid_change();
CREATE TRIGGER outcome_ledger_observations_no_update BEFORE UPDATE ON outcome_ledger_observations FOR EACH ROW EXECUTE FUNCTION outcome_ledger_forbid_change();
CREATE TRIGGER outcome_ledger_experiments_no_truncate BEFORE TRUNCATE ON outcome_ledger_experiments FOR EACH STATEMENT EXECUTE FUNCTION outcome_ledger_forbid_change();
CREATE TRIGGER outcome_ledger_decisions_no_truncate BEFORE TRUNCATE ON outcome_ledger_decisions FOR EACH STATEMENT EXECUTE FUNCTION outcome_ledger_forbid_change();
CREATE TRIGGER outcome_ledger_actions_no_truncate BEFORE TRUNCATE ON outcome_ledger_actions FOR EACH STATEMENT EXECUTE FUNCTION outcome_ledger_forbid_change();
CREATE TRIGGER outcome_ledger_observations_no_truncate BEFORE TRUNCATE ON outcome_ledger_observations FOR EACH STATEMENT EXECUTE FUNCTION outcome_ledger_forbid_change();

-- RLS: tenant-policy (USING + WITH CHECK) og RESTRICTIVE rom-policy ---------------------------------------------------------------------------------------------------------------------------------------

ALTER TABLE outcome_ledger_experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE outcome_ledger_experiments FORCE ROW LEVEL SECURITY;
CREATE POLICY outcome_ledger_experiments_tenant ON outcome_ledger_experiments
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY outcome_ledger_experiments_space ON outcome_ledger_experiments AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE outcome_ledger_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE outcome_ledger_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY outcome_ledger_decisions_tenant ON outcome_ledger_decisions
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY outcome_ledger_decisions_space ON outcome_ledger_decisions AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE outcome_ledger_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE outcome_ledger_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY outcome_ledger_actions_tenant ON outcome_ledger_actions
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY outcome_ledger_actions_space ON outcome_ledger_actions AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE outcome_ledger_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE outcome_ledger_observations FORCE ROW LEVEL SECURITY;
CREATE POLICY outcome_ledger_observations_tenant ON outcome_ledger_observations
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY outcome_ledger_observations_space ON outcome_ledger_observations AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

-- Rettigheter: SELECT/INSERT/DELETE (DELETE = erasure og oppbevaring); eksperimenter i tillegg UPDATE av KUN status (kolonne-grant + trigger). Aldri TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT, DELETE ON outcome_ledger_experiments TO jarvis_app;
GRANT UPDATE (status, status_changed_at) ON outcome_ledger_experiments TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON outcome_ledger_decisions TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON outcome_ledger_actions TO jarvis_app;
GRANT SELECT, INSERT, DELETE ON outcome_ledger_observations TO jarvis_app;

REVOKE ALL ON FUNCTION outcome_ledger_all_distinct(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION outcome_ledger_stamp() FROM PUBLIC;
REVOKE ALL ON FUNCTION outcome_ledger_forbid_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION outcome_ledger_experiments_guard_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION outcome_ledger_decisions_guard_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION outcome_ledger_observations_guard_insert() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION outcome_ledger_all_distinct(text[]) TO jarvis_app;
GRANT EXECUTE ON FUNCTION outcome_ledger_stamp() TO jarvis_app;
GRANT EXECUTE ON FUNCTION outcome_ledger_forbid_change() TO jarvis_app;
GRANT EXECUTE ON FUNCTION outcome_ledger_experiments_guard_update() TO jarvis_app;
GRANT EXECUTE ON FUNCTION outcome_ledger_decisions_guard_insert() TO jarvis_app;
GRANT EXECUTE ON FUNCTION outcome_ledger_observations_guard_insert() TO jarvis_app;
