-- WP-JX7a (HF5 JX-7a): kunnskapshull (`knowledge_gap_requests`). DORMANT: ingen kode skriver tabellen før JARVIS_KNOWLEDGE_GAP=on. Et hull er en NOTERING om at Jarvis mangler kunnskap: det gir aldri autoritet,
-- utfører aldri noe og starter verken forskning, nettkall eller modellkall. Raden bærer kun lukkede koder, digester, referanser og en mal-generert setning - aldri tekst fra en hendelse, en jobb, et verktøyresultat
-- eller en kunnskapskilde, og aldri noe fra helse eller gjesterom.
--
-- KLASSIFISERING (MC-8a): ORG_OWNED. Tenant- og rom-avgrensningen håndheves i databasen: fire tenant-policyer (SELECT/INSERT/UPDATE/DELETE) og en RESTRICTIVE rom-policy som AND-es med dem. `memory_space_id` har
-- i tillegg en CHECK uten helse og gjesterom.
--
-- INVARIANTER (triggere, gjelder også en superbruker): en ny rad er alltid `open` uten rutereferanse; kun status, ex_ref, updated_at og expires_at kan endres (status går open -> routed|dismissed|expired og
-- routed -> dismissed|expired; ex_ref settes kun ved open -> routed; expires_at endres kun ved avvisning); en `routed` rad har alltid ex_ref. En aktiv rad kan bare slettes av en sletting (erasure,
-- `jarvis.erasure_in_progress = 'true'`); avviste og utløpte rader slettes av sveipet etter karenstid.
--
-- DEDUPE: `source_digest` (hvert signal gir høyst én rad) og `dedupe_key` (samme person, rom og gjenstand: høyst ETT aktivt hull).
--
-- TIDER: alle tidspunkter settes av tjenesten (injisert klokke); ingen kolonne har DEFAULT now().
--
-- Rollback: forover-only. Med flagget AV leser og skriver ingen kode tabellen (sletteplanen rører den kun når en sletting kjøres). Se docs/runbooks/WPJX7A_KNOWLEDGE_GAP.md.

SET LOCAL lock_timeout = '10s';

-- jarvis-class: knowledge_gap_requests ORG_OWNED

CREATE TABLE knowledge_gap_requests (
  tenant_id       text        NOT NULL REFERENCES tenants (tenant_id),
  gap_id          text        NOT NULL,
  memory_space_id text        NOT NULL,
  person_id       text        NOT NULL,
  source_kind     text        NOT NULL,
  -- SHA-256 av signalet (hendelse, kilde eller siste feil). `subject_digest` er gjenstanden (verktøy, profil, spørsmålsref, kunnskapskilde): aldri klartekst.
  source_digest   text        NOT NULL,
  subject_digest  text        NOT NULL,
  dedupe_key      text        NOT NULL,
  task_id         text,
  session_id      text,
  -- Kun mal-generert tekst (se `detector.ts`); skannet for hemmeligheter før den skrives.
  question        text,
  question_ref    text,
  trigger_kind    text        NOT NULL,
  impact          text        NOT NULL,
  urgency         text        NOT NULL,
  scope           text        NOT NULL,
  sensitivity     text        NOT NULL,
  -- Referanse fra Expert Router (kun satt når ruteren har godtatt hullet).
  ex_ref          text,
  status          text        NOT NULL DEFAULT 'open',
  signal_at       timestamptz NOT NULL,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  CONSTRAINT knowledge_gap_requests_pkey PRIMARY KEY (tenant_id, gap_id),
  CONSTRAINT knowledge_gap_requests_source_key UNIQUE (tenant_id, source_digest),
  CONSTRAINT knowledge_gap_requests_id_ck CHECK (gap_id ~ '^gap_[0-9a-f]{32}$'),
  CONSTRAINT knowledge_gap_requests_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'home', 'shared')),
  CONSTRAINT knowledge_gap_requests_person_ck CHECK (person_id ~ '^[^[:space:][:cntrl:]]{1,200}$'),
  CONSTRAINT knowledge_gap_requests_source_ck CHECK (source_kind IN ('knowledge_needed_event', 'repeated_tool_failure', 'repeated_task_failure', 'knowledge_source_invalidated', 'knowledge_source_stale')),
  CONSTRAINT knowledge_gap_requests_digest_ck CHECK (source_digest ~ '^[0-9a-f]{64}$' AND subject_digest ~ '^[0-9a-f]{64}$' AND dedupe_key ~ '^[0-9a-f]{64}$'),
  CONSTRAINT knowledge_gap_requests_correlation_ck CHECK ((task_id IS NOT NULL OR session_id IS NOT NULL)
    AND (task_id IS NULL OR task_id ~ '^[^[:space:][:cntrl:]]{1,200}$') AND (session_id IS NULL OR session_id ~ '^[^[:space:][:cntrl:]]{1,200}$')),
  CONSTRAINT knowledge_gap_requests_question_ck CHECK (question IS NULL OR (length(question) BETWEEN 1 AND 500 AND question !~ '[[:cntrl:]]')),
  CONSTRAINT knowledge_gap_requests_question_ref_ck CHECK (question_ref IS NULL OR question_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'),
  CONSTRAINT knowledge_gap_requests_event_ref_ck CHECK (source_kind <> 'knowledge_needed_event' OR question_ref IS NOT NULL),
  CONSTRAINT knowledge_gap_requests_ex_ref_ck CHECK (ex_ref IS NULL OR ex_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'),
  CONSTRAINT knowledge_gap_requests_trigger_ck CHECK (trigger_kind IN ('capture_gap', 'task_failure', 'recall_replacement', 'practice_gap')),
  CONSTRAINT knowledge_gap_requests_impact_ck CHECK (impact IN ('low', 'medium', 'high')),
  CONSTRAINT knowledge_gap_requests_urgency_ck CHECK (urgency IN ('routine', 'soon', 'blocking')),
  CONSTRAINT knowledge_gap_requests_scope_ck CHECK (scope IN ('private', 'company')),
  CONSTRAINT knowledge_gap_requests_sensitivity_ck CHECK (sensitivity IN ('PUBLIC_OR_LOW_SENSITIVITY', 'PRIVATE', 'BUSINESS_CONFIDENTIAL')),
  CONSTRAINT knowledge_gap_requests_status_ck CHECK (status IN ('open', 'routed', 'dismissed', 'expired')),
  CONSTRAINT knowledge_gap_requests_routed_ck CHECK (status <> 'routed' OR ex_ref IS NOT NULL),
  CONSTRAINT knowledge_gap_requests_times_ck CHECK (updated_at >= created_at AND expires_at >= created_at)
);

-- Ett aktivt hull per person, rom og gjenstand (lageret sjekker det samme under lås; indeksen er sikkerhetsnettet).
CREATE UNIQUE INDEX knowledge_gap_requests_active_dedupe ON knowledge_gap_requests (tenant_id, dedupe_key) WHERE status IN ('open', 'routed');
CREATE INDEX knowledge_gap_requests_dedupe ON knowledge_gap_requests (tenant_id, dedupe_key);
CREATE INDEX knowledge_gap_requests_list ON knowledge_gap_requests (tenant_id, created_at DESC);
CREATE INDEX knowledge_gap_requests_expiry ON knowledge_gap_requests (tenant_id, status, expires_at);
CREATE INDEX knowledge_gap_requests_person ON knowledge_gap_requests (tenant_id, person_id);

CREATE FUNCTION jarvis_knowledge_gap_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.status <> 'open' OR NEW.ex_ref IS NOT NULL THEN
    RAISE EXCEPTION 'knowledge_gap_new_row_must_be_open' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION jarvis_knowledge_gap_update_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (pg_catalog.to_jsonb(NEW) - 'status' - 'ex_ref' - 'updated_at' - 'expires_at') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'status' - 'ex_ref' - 'updated_at' - 'expires_at') THEN
    RAISE EXCEPTION 'knowledge_gap_content_immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT ((OLD.status = 'open' AND NEW.status IN ('routed', 'dismissed', 'expired')) OR (OLD.status = 'routed' AND NEW.status IN ('dismissed', 'expired'))) THEN
    RAISE EXCEPTION 'knowledge_gap_transition_forbidden: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF NEW.ex_ref IS DISTINCT FROM OLD.ex_ref AND NOT (OLD.status = 'open' AND NEW.status = 'routed' AND OLD.ex_ref IS NULL) THEN
    RAISE EXCEPTION 'knowledge_gap_ex_ref_only_when_routed' USING ERRCODE = '23514';
  END IF;
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at AND NOT (NEW.status = 'dismissed' AND OLD.status IN ('open', 'routed')) THEN
    RAISE EXCEPTION 'knowledge_gap_expiry_only_on_dismiss' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION jarvis_knowledge_gap_delete_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.status IN ('dismissed', 'expired') OR pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'knowledge_gap_delete_forbidden' USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER knowledge_gap_requests_insert_guard BEFORE INSERT ON knowledge_gap_requests FOR EACH ROW EXECUTE FUNCTION jarvis_knowledge_gap_insert_guard();
CREATE TRIGGER knowledge_gap_requests_update_guard BEFORE UPDATE ON knowledge_gap_requests FOR EACH ROW EXECUTE FUNCTION jarvis_knowledge_gap_update_guard();
CREATE TRIGGER knowledge_gap_requests_delete_guard BEFORE DELETE ON knowledge_gap_requests FOR EACH ROW EXECUTE FUNCTION jarvis_knowledge_gap_delete_guard();

ALTER TABLE knowledge_gap_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_gap_requests FORCE ROW LEVEL SECURITY;

CREATE POLICY knowledge_gap_requests_tenant_select ON knowledge_gap_requests FOR SELECT
  USING (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY knowledge_gap_requests_tenant_insert ON knowledge_gap_requests FOR INSERT
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY knowledge_gap_requests_tenant_update ON knowledge_gap_requests FOR UPDATE
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY knowledge_gap_requests_tenant_delete ON knowledge_gap_requests FOR DELETE
  USING (tenant_id = current_setting('jarvis.tenant_id', true));

CREATE POLICY knowledge_gap_requests_space ON knowledge_gap_requests AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

-- Minste privilegium: kun forløpsfeltene kan endres; aldri TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT, DELETE ON knowledge_gap_requests TO jarvis_app;
GRANT UPDATE (status, ex_ref, updated_at, expires_at) ON knowledge_gap_requests TO jarvis_app;
