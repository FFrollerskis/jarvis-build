-- WP-JX5a (HF5 JX-5 del a): telefonikjernen. EXPAND-ONLY (forover-only: kun nye tabeller, funksjoner og indekser; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data).
-- Status: DORMANT. Tabellene brukes kun når `JARVIS_TELEPHONY=on`; leverandøren er i denne pakken KUN den falske (`fake`), ekte adaptere er JX5c.
--
-- HVA: `telephony_numbers` er eierens telefonnumre (nummeret som ringes avgjør tenant og minneområde, aldri innringeren eller en modell), `telephony_call_sessions` sesjonens tilstand (13 tilstander) og
-- `telephony_call_session_events` den append-only historikken (en rad per hendelse, med (retning : fra > til : hendelse) i en lukket liste). Ingen fritekst fra samtaler lagres (L7): kun id-er, enum-er,
-- hasher, maskerte numre og, mens sesjonen er åpen, mottakernummeret og (utgående) manuset. Begge nullstilles når sesjonen blir terminal.
--
-- Klassifisering (MC8a): alle tre ORG_OWNED (tenant + memory space). RLS FORCE med WITH CHECK på tenant og en RESTRICTIVE romregel (`jarvis.memory_spaces`). Ingen SECURITY DEFINER; hver funksjon har sin EGEN `SET search_path`.
-- Rettigheter (minste privilegium): jarvis_app får SELECT/INSERT/DELETE og UPDATE kun av forløpsfeltene. DELETE er nektet av trigger utenom en erasure-transaksjon (`jarvis.erasure_in_progress = 'true'`) eller,
-- for sesjoner og hendelser, en oppbevaringsrydding (`jarvis.telephony_retention = 'true'`) av en UTLØPT sesjon; TRUNCATE og UPDATE av hendelser nektes alltid.
--
-- Konsistens (utsatt til commit): hver opprettelse og hver endring av en sesjon har en hendelsesrad fra SAMME transaksjon, og `version`/`state` er alltid lik siste hendelses `seq`/`to_state`.
-- Den lukkede overgangstabellen speiler `TRANSITIONS` i `modules/telephony/src/machine.ts` (en test sammenligner). En endring kommer som en ny migrasjon, aldri som redigering av denne.
--
-- Rollback: forover-only. Eldre kode ignorerer tabellene. Se docs/runbooks/WPJX5A_TELEPHONY.md.

-- jarvis-class: telephony_numbers ORG_OWNED
CREATE TABLE telephony_numbers (
  number_id            text        NOT NULL,
  tenant_id            text        NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id      text        NOT NULL,
  -- Eierens eget nummer (E.164). Tenant avgjøres av dette, aldri av innringeren.
  e164                 text        NOT NULL,
  -- Menneskelig overføring (eierens egen telefon). Aldri en av egne numre (løkke).
  transfer_e164        text,
  max_active_inbound   integer     NOT NULL DEFAULT 1,
  status               text        NOT NULL DEFAULT 'active',
  created_by_person_id text        NOT NULL,
  task_id              text,
  session_id           text        NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at           timestamptz,
  PRIMARY KEY (tenant_id, number_id),
  CONSTRAINT telephony_numbers_space_key UNIQUE (tenant_id, number_id, memory_space_id),
  CONSTRAINT telephony_numbers_id_ck CHECK (number_id ~ '^tnu_[a-z2-7]{26}$'),
  CONSTRAINT telephony_numbers_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'shared')),
  CONSTRAINT telephony_numbers_e164_ck CHECK (e164 ~ '^\+[1-9][0-9]{7,14}$'),
  CONSTRAINT telephony_numbers_transfer_ck CHECK (transfer_e164 IS NULL OR (transfer_e164 ~ '^\+[1-9][0-9]{7,14}$' AND transfer_e164 <> e164)),
  CONSTRAINT telephony_numbers_capacity_ck CHECK (max_active_inbound BETWEEN 1 AND 50),
  CONSTRAINT telephony_numbers_status_ck CHECK (status IN ('active', 'revoked')),
  CONSTRAINT telephony_numbers_revoked_ck CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CONSTRAINT telephony_numbers_person_ck CHECK (created_by_person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT telephony_numbers_session_ck CHECK (session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
-- Ett aktivt nummer tilhører ÉN tenant (ellers ville «nummeret som ble ringt» vært tvetydig). Konflikten forteller eieren at nummeret er i bruk, aldri hvem som har det.
CREATE UNIQUE INDEX telephony_numbers_active_e164 ON telephony_numbers (e164) WHERE status = 'active';

-- jarvis-class: telephony_call_sessions ORG_OWNED
CREATE TABLE telephony_call_sessions (
  call_id             text        NOT NULL,
  tenant_id           text        NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id     text        NOT NULL,
  direction           text        NOT NULL,
  state               text        NOT NULL,
  version             integer     NOT NULL DEFAULT 1,
  number_id           text        NOT NULL,
  provider            text,
  provider_call_id    text,
  idempotency_key     text        NOT NULL,
  -- HMAC over den kanoniske kommandoen (utgående): samme nøkkel med et annet innhold avvises. Aldri innholdet.
  request_digest      text,
  -- Motparten: tenant-bundet hash og maskert hint beholdes (historikk); selve nummeret kun mens sesjonen er åpen.
  remote_hash         text,
  remote_hint         text,
  remote_e164         text,
  -- Kun utgående og kun mens sesjonen er åpen: det eieren vil ha sagt (uten AI-opplysningen, som legges til ved utsending).
  script              text,
  purpose             text,
  purpose_basis       text,
  -- Eierens eget korte grunnlag (ikke samtaleinnhold); journalføres av kommunikasjonspolicyen ved utsending.
  purpose_basis_note  text,
  content_sha256      text,
  -- Markedsføring: datert, BESTÅTT reservasjons-/samtykkekontroll lagret på anropsintensjonen.
  marketing_check     jsonb,
  -- Ingen fremmednøkkel til identiteten: en slettet identitet er en markert peker, aldri en tapt historikk.
  identity_id         text,
  identity_confidence text        NOT NULL DEFAULT 'unknown',
  emergency           boolean     NOT NULL DEFAULT false,
  automation_stopped  boolean     NOT NULL DEFAULT false,
  comms_log_id        text,
  end_reason          text,
  expires_at          timestamptz,
  callback_of         text,
  actor_person_id     text        NOT NULL,
  task_id             text,
  session_id          text        NOT NULL,
  source              text        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at           timestamptz,
  retention_until     timestamptz,
  PRIMARY KEY (tenant_id, call_id),
  CONSTRAINT telephony_call_sessions_space_key UNIQUE (tenant_id, call_id, memory_space_id),
  CONSTRAINT telephony_call_sessions_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT telephony_call_sessions_number_fk FOREIGN KEY (tenant_id, number_id, memory_space_id) REFERENCES telephony_numbers (tenant_id, number_id, memory_space_id),
  CONSTRAINT telephony_call_sessions_id_ck CHECK (call_id ~ '^tcl_[a-z2-7]{26}$'),
  CONSTRAINT telephony_call_sessions_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'shared')),
  CONSTRAINT telephony_call_sessions_state_ck CHECK (
    (direction = 'outbound' AND state IN ('queued', 'dialing', 'ringing', 'active', 'unknown', 'completed', 'failed', 'canceled', 'expired'))
    OR (direction = 'inbound' AND state IN ('ringing', 'active', 'overflow', 'transfer_pending', 'callback_pending', 'completed', 'transferred', 'canceled', 'expired'))
  ),
  CONSTRAINT telephony_call_sessions_version_ck CHECK (version >= 1),
  CONSTRAINT telephony_call_sessions_provider_ck CHECK (provider IS NULL OR provider IN ('fake', 'twilio', 'telnyx')),
  CONSTRAINT telephony_call_sessions_provider_call_ck CHECK (provider_call_id IS NULL OR (provider IS NOT NULL AND provider_call_id ~ '^[A-Za-z0-9._:-]{1,100}$')),
  CONSTRAINT telephony_call_sessions_key_ck CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'),
  CONSTRAINT telephony_call_sessions_digest_ck CHECK (request_digest IS NULL OR request_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT telephony_call_sessions_remote_ck CHECK (
    (remote_hash IS NULL OR remote_hash ~ '^[0-9a-f]{64}$')
    AND (remote_hint IS NULL OR char_length(remote_hint) BETWEEN 1 AND 24)
    AND (remote_e164 IS NULL OR remote_e164 ~ '^\+[1-9][0-9]{7,14}$')
  ),
  CONSTRAINT telephony_call_sessions_script_ck CHECK (script IS NULL OR char_length(script) BETWEEN 1 AND 2000),
  CONSTRAINT telephony_call_sessions_purpose_ck CHECK (purpose IS NULL OR purpose IN ('transactional', 'agreed', 'marketing')),
  CONSTRAINT telephony_call_sessions_note_ck CHECK (purpose_basis_note IS NULL OR char_length(purpose_basis_note) BETWEEN 1 AND 200),
  -- Utgående har alltid formål og mottaker; innkommende har aldri formål, manus eller markedsføringsbevis. NULL-sikret.
  CONSTRAINT telephony_call_sessions_direction_ck CHECK (COALESCE(
    CASE direction
      WHEN 'outbound' THEN purpose IS NOT NULL AND remote_hash IS NOT NULL AND request_digest IS NOT NULL AND content_sha256 IS NOT NULL
      ELSE purpose IS NULL AND purpose_basis IS NULL AND purpose_basis_note IS NULL AND script IS NULL AND marketing_check IS NULL AND callback_of IS NULL AND comms_log_id IS NULL
    END, false)),
  -- Markedsføring uten bestått, datert kontroll kan ikke engang lagres (fail-closed i databasen, ikke bare i tjenesten).
  CONSTRAINT telephony_call_sessions_marketing_ck CHECK (
    purpose IS DISTINCT FROM 'marketing'
    OR COALESCE(marketing_check ->> 'reservation_register' = 'not_reserved' AND marketing_check ->> 'prior_consent' = 'true' AND marketing_check ->> 'checked_at' IS NOT NULL, false)
  ),
  CONSTRAINT telephony_call_sessions_identity_ck CHECK (COALESCE(
    CASE WHEN identity_id IS NULL THEN identity_confidence IN ('unknown', 'owner_corrected') ELSE identity_confidence IN ('uncertain', 'matched', 'owner_corrected') END, false)),
  CONSTRAINT telephony_call_sessions_identity_format_ck CHECK (identity_id IS NULL OR identity_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'),
  CONSTRAINT telephony_call_sessions_emergency_ck CHECK (NOT emergency OR automation_stopped),
  CONSTRAINT telephony_call_sessions_end_ck CHECK (COALESCE(
    CASE state
      WHEN 'completed' THEN end_reason IN ('completed_normal', 'callback_resolved', 'owner_closed')
      WHEN 'transferred' THEN end_reason = 'transferred_to_human'
      WHEN 'failed' THEN end_reason IN ('provider_rejected', 'provider_error', 'not_sent', 'no_answer', 'busy', 'owner_closed')
      WHEN 'canceled' THEN end_reason = 'canceled_by_owner'
      WHEN 'expired' THEN end_reason IN ('queue_expired', 'callback_expired', 'unresolved_expired')
      ELSE end_reason IS NULL
    END, false)),
  CONSTRAINT telephony_call_sessions_closed_ck CHECK (
    (state IN ('completed', 'transferred', 'failed', 'canceled', 'expired')) = (closed_at IS NOT NULL)
    -- Oppbevaringsfristen finnes hvis og bare hvis sesjonen er avsluttet: en levende samtale kan aldri gjøres slettbar.
    AND (closed_at IS NULL) = (retention_until IS NULL)
    AND (closed_at IS NULL OR (remote_e164 IS NULL AND script IS NULL))
  ),
  CONSTRAINT telephony_call_sessions_expiry_ck CHECK (state NOT IN ('queued', 'callback_pending') OR expires_at IS NOT NULL),
  CONSTRAINT telephony_call_sessions_callback_ck CHECK (callback_of IS NULL OR callback_of ~ '^tcl_[a-z2-7]{26}$'),
  CONSTRAINT telephony_call_sessions_person_ck CHECK (actor_person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT telephony_call_sessions_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT telephony_call_sessions_session_ck CHECK (session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT telephony_call_sessions_source_ck CHECK (source IN ('tool', 'webhook', 'sweep'))
);
CREATE UNIQUE INDEX telephony_call_sessions_provider_call ON telephony_call_sessions (tenant_id, provider, provider_call_id) WHERE provider_call_id IS NOT NULL;
-- Høyst ett ÅPENT utgående anrop per mottaker: også et `unknown` (uavklart) anrop sperrer for et nytt til eieren har avklart det.
CREATE UNIQUE INDEX telephony_call_sessions_one_open_outbound ON telephony_call_sessions (tenant_id, remote_hash)
  WHERE direction = 'outbound' AND state IN ('queued', 'dialing', 'ringing', 'active', 'unknown');
CREATE INDEX telephony_call_sessions_open_idx ON telephony_call_sessions (tenant_id, memory_space_id, state) WHERE state NOT IN ('completed', 'transferred', 'failed', 'canceled', 'expired');
CREATE INDEX telephony_call_sessions_retention_idx ON telephony_call_sessions (tenant_id, retention_until) WHERE retention_until IS NOT NULL;
CREATE INDEX telephony_call_sessions_number_idx ON telephony_call_sessions (tenant_id, number_id, memory_space_id);

-- jarvis-class: telephony_call_session_events ORG_OWNED
CREATE TABLE telephony_call_session_events (
  event_id            text        NOT NULL,
  tenant_id           text        NOT NULL REFERENCES tenants (tenant_id),
  call_id             text        NOT NULL,
  memory_space_id     text        NOT NULL,
  -- Satt av databasen: neste nummer for sesjonen.
  seq                 integer     NOT NULL DEFAULT 0,
  direction           text        NOT NULL,
  from_state          text,
  to_state            text        NOT NULL,
  event_type          text        NOT NULL,
  -- Kort kode UTEN sifre: et telefonnummer kan aldri havne her.
  reason_code         text        NOT NULL,
  actor_kind          text        NOT NULL,
  actor_person_id     text        NOT NULL,
  channel             text        NOT NULL,
  provider            text,
  -- Kun på den SISTE raden i en leverandør-leveranse: en gjenspilling får samme svar og gjør ingenting.
  provider_event_id   text,
  response_code       text,
  payload_hmac        text,
  identity_id         text,
  identity_confidence text,
  task_id             text,
  session_id          text        NOT NULL,
  txid                bigint      NOT NULL DEFAULT txid_current(),
  occurred_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT telephony_call_session_events_seq_key UNIQUE (tenant_id, call_id, seq),
  CONSTRAINT telephony_call_session_events_session_fk FOREIGN KEY (tenant_id, call_id, memory_space_id) REFERENCES telephony_call_sessions (tenant_id, call_id, memory_space_id),
  CONSTRAINT telephony_call_session_events_id_ck CHECK (event_id ~ '^tce_[a-z2-7]{26}$'),
  CONSTRAINT telephony_call_session_events_seq_ck CHECK (seq >= 1),
  CONSTRAINT telephony_call_session_events_reason_ck CHECK (reason_code ~ '^[a-z_]{1,64}$'),
  CONSTRAINT telephony_call_session_events_actor_ck CHECK (actor_kind IN ('owner', 'system', 'provider')),
  CONSTRAINT telephony_call_session_events_person_ck CHECK (actor_person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT telephony_call_session_events_channel_ck CHECK (channel IN ('tool', 'webhook', 'sweep')),
  CONSTRAINT telephony_call_session_events_provider_ck CHECK (provider IS NULL OR provider IN ('fake', 'twilio', 'telnyx')),
  CONSTRAINT telephony_call_session_events_delivery_ck CHECK (COALESCE(
    CASE WHEN provider_event_id IS NULL THEN response_code IS NULL AND payload_hmac IS NULL
    ELSE provider IS NOT NULL AND provider_event_id ~ '^[A-Za-z0-9._:-]{1,100}$' AND payload_hmac ~ '^[0-9a-f]{64}$' AND response_code IN (
      'greet_gather', 'emergency_transfer', 'emergency_callback', 'handoff_transfer', 'handoff_callback', 'overflow_transfer', 'overflow_callback', 'brake_callback', 'acknowledge', 'goodbye'
    ) END, false)),
  CONSTRAINT telephony_call_session_events_identity_ck CHECK (identity_confidence IS NULL OR identity_confidence IN ('unknown', 'uncertain', 'matched', 'owner_corrected')),
  CONSTRAINT telephony_call_session_events_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT telephony_call_session_events_session_ck CHECK (session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- Kun LOVLIGE (retning : fra > til : hendelse). Opprettelsen har tom fra-tilstand. NULL-sikret.
  CONSTRAINT telephony_call_session_events_transition_ck CHECK (
    (direction || ':' || COALESCE(from_state, '') || '>' || to_state || ':' || event_type) = ANY (ARRAY[
      'outbound:>queued:enqueued', 'outbound:queued>dialing:dispatch_started', 'outbound:dialing>queued:dispatch_denied', 'outbound:dialing>ringing:provider_accepted',
      'outbound:dialing>failed:provider_rejected', 'outbound:dialing>unknown:outcome_unknown', 'outbound:dialing>ringing:recovered', 'outbound:dialing>failed:recovered',
      'outbound:dialing>unknown:recovered', 'outbound:unknown>ringing:recovered', 'outbound:queued>canceled:canceled', 'outbound:queued>expired:expired', 'outbound:unknown>expired:expired', 'outbound:ringing>active:answered',
      'outbound:unknown>active:answered', 'outbound:ringing>completed:ended', 'outbound:active>completed:ended', 'outbound:unknown>completed:ended', 'outbound:ringing>failed:failed',
      'outbound:active>failed:failed', 'outbound:unknown>failed:failed', 'outbound:ringing>unknown:timed_out', 'outbound:active>unknown:timed_out',
      'outbound:unknown>completed:owner_closed', 'outbound:unknown>failed:owner_closed', 'outbound:ringing>ringing:emergency_detected', 'outbound:active>active:emergency_detected',
      'outbound:unknown>unknown:emergency_detected', 'inbound:>ringing:received', 'inbound:ringing>active:accepted', 'inbound:ringing>overflow:overflowed',
      'inbound:ringing>transfer_pending:transfer_requested', 'inbound:active>transfer_pending:transfer_requested', 'inbound:overflow>transfer_pending:transfer_requested',
      'inbound:ringing>callback_pending:callback_requested', 'inbound:active>callback_pending:callback_requested', 'inbound:overflow>callback_pending:callback_requested',
      'inbound:transfer_pending>transferred:transfer_completed', 'inbound:transfer_pending>callback_pending:transfer_failed', 'inbound:ringing>transfer_pending:emergency_detected',
      'inbound:active>transfer_pending:emergency_detected', 'inbound:overflow>transfer_pending:emergency_detected', 'inbound:ringing>callback_pending:emergency_detected',
      'inbound:active>callback_pending:emergency_detected', 'inbound:overflow>callback_pending:emergency_detected', 'inbound:transfer_pending>transfer_pending:emergency_detected',
      'inbound:callback_pending>callback_pending:emergency_detected', 'inbound:ringing>callback_pending:ended', 'inbound:active>callback_pending:ended',
      'inbound:overflow>callback_pending:ended', 'inbound:transfer_pending>callback_pending:ended', 'inbound:ringing>callback_pending:failed', 'inbound:active>callback_pending:failed',
      'inbound:overflow>callback_pending:failed', 'inbound:transfer_pending>callback_pending:failed', 'inbound:ringing>callback_pending:timed_out',
      'inbound:active>callback_pending:timed_out', 'inbound:overflow>callback_pending:timed_out', 'inbound:transfer_pending>callback_pending:timed_out',
      'inbound:callback_pending>completed:callback_resolved', 'inbound:callback_pending>expired:callback_expired', 'inbound:callback_pending>canceled:canceled',
      'inbound:ringing>ringing:caller_match_corrected', 'inbound:active>active:caller_match_corrected', 'inbound:overflow>overflow:caller_match_corrected',
      'inbound:transfer_pending>transfer_pending:caller_match_corrected', 'inbound:callback_pending>callback_pending:caller_match_corrected',
      'inbound:completed>completed:caller_match_corrected', 'inbound:transferred>transferred:caller_match_corrected', 'inbound:canceled>canceled:caller_match_corrected',
      'inbound:expired>expired:caller_match_corrected'
    ]::text[])
  )
);
CREATE UNIQUE INDEX telephony_call_session_events_delivery ON telephony_call_session_events (tenant_id, provider, provider_event_id) WHERE provider_event_id IS NOT NULL;
CREATE INDEX telephony_call_session_events_session_idx ON telephony_call_session_events (tenant_id, call_id, memory_space_id);

-- RLS: tenant (USING + WITH CHECK) og en RESTRICTIVE romregel.
ALTER TABLE telephony_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE telephony_numbers FORCE ROW LEVEL SECURITY;
CREATE POLICY telephony_numbers_tenant ON telephony_numbers
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY telephony_numbers_space ON telephony_numbers AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE telephony_call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE telephony_call_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY telephony_call_sessions_tenant ON telephony_call_sessions
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY telephony_call_sessions_space ON telephony_call_sessions AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE telephony_call_session_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE telephony_call_session_events FORCE ROW LEVEL SECURITY;
CREATE POLICY telephony_call_session_events_tenant ON telephony_call_session_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY telephony_call_session_events_space ON telephony_call_session_events AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

REVOKE ALL ON TABLE telephony_numbers FROM PUBLIC;
REVOKE ALL ON TABLE telephony_numbers FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, DELETE ON telephony_numbers TO jarvis_app;
GRANT UPDATE (transfer_e164, max_active_inbound, status) ON telephony_numbers TO jarvis_app;
REVOKE ALL ON TABLE telephony_call_sessions FROM PUBLIC;
REVOKE ALL ON TABLE telephony_call_sessions FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, DELETE ON telephony_call_sessions TO jarvis_app;
-- Kun forløpsfeltene: en sesjon kan aldri få et annet nummer, en annen motpart, et annet formål eller et annet manus enn det den ble opprettet med.
GRANT UPDATE (state, version, provider, provider_call_id, remote_e164, script, identity_id, identity_confidence, emergency, automation_stopped, comms_log_id, end_reason, expires_at, retention_until) ON telephony_call_sessions TO jarvis_app;
REVOKE ALL ON TABLE telephony_call_session_events FROM PUBLIC;
REVOKE ALL ON TABLE telephony_call_session_events FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, DELETE ON telephony_call_session_events TO jarvis_app;

-- DELETE kun i en erasure-transaksjon, eller (sesjoner og hendelser) i en oppbevaringsrydding av en utløpt sesjon.
CREATE FUNCTION jarvis_telephony_delete_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  until_at timestamptz;
BEGIN
  IF pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  IF pg_catalog.current_setting('jarvis.telephony_retention', true) = 'true' AND TG_TABLE_NAME <> 'telephony_numbers' THEN
    IF TG_TABLE_NAME = 'telephony_call_sessions' THEN
      until_at := OLD.retention_until;
    ELSE
      SELECT s.retention_until INTO until_at FROM telephony_call_sessions s WHERE s.tenant_id = OLD.tenant_id AND s.call_id = OLD.call_id;
    END IF;
    IF until_at IS NOT NULL AND until_at <= pg_catalog.clock_timestamp() THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'telephony_delete_forbidden: %', TG_TABLE_NAME USING ERRCODE = '23514';
END
$$;
CREATE FUNCTION jarvis_telephony_forbid() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'telephony_change_forbidden: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER telephony_numbers_delete_guard BEFORE DELETE ON telephony_numbers
  FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_delete_guard();
CREATE TRIGGER telephony_call_sessions_delete_guard BEFORE DELETE ON telephony_call_sessions
  FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_delete_guard();
CREATE TRIGGER telephony_call_session_events_delete_guard BEFORE DELETE ON telephony_call_session_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_delete_guard();
CREATE TRIGGER telephony_call_session_events_no_update BEFORE UPDATE ON telephony_call_session_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_forbid();
CREATE TRIGGER telephony_numbers_no_truncate BEFORE TRUNCATE ON telephony_numbers
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_telephony_forbid();
CREATE TRIGGER telephony_call_sessions_no_truncate BEFORE TRUNCATE ON telephony_call_sessions
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_telephony_forbid();
CREATE TRIGGER telephony_call_session_events_no_truncate BEFORE TRUNCATE ON telephony_call_session_events
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_telephony_forbid();
ALTER TABLE telephony_numbers ENABLE ALWAYS TRIGGER telephony_numbers_delete_guard;
ALTER TABLE telephony_call_sessions ENABLE ALWAYS TRIGGER telephony_call_sessions_delete_guard;
ALTER TABLE telephony_call_session_events ENABLE ALWAYS TRIGGER telephony_call_session_events_delete_guard;
ALTER TABLE telephony_call_session_events ENABLE ALWAYS TRIGGER telephony_call_session_events_no_update;
ALTER TABLE telephony_numbers ENABLE ALWAYS TRIGGER telephony_numbers_no_truncate;
ALTER TABLE telephony_call_sessions ENABLE ALWAYS TRIGGER telephony_call_sessions_no_truncate;
ALTER TABLE telephony_call_session_events ENABLE ALWAYS TRIGGER telephony_call_session_events_no_truncate;

-- Numre: opprettes aktive; identiteten er uforanderlig; et tilbakekalt nummer blir aldri aktivt igjen (opprett et nytt).
CREATE FUNCTION jarvis_telephony_numbers_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'active' OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'telephony_number_must_start_active' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF (NEW.number_id, NEW.tenant_id, NEW.memory_space_id, NEW.e164, NEW.created_by_person_id, NEW.task_id, NEW.session_id, NEW.created_at)
     IS DISTINCT FROM (OLD.number_id, OLD.tenant_id, OLD.memory_space_id, OLD.e164, OLD.created_by_person_id, OLD.task_id, OLD.session_id, OLD.created_at) THEN
    RAISE EXCEPTION 'telephony_number_identity_is_immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'telephony_number_is_revoked' USING ERRCODE = '23514';
  END IF;
  NEW.revoked_at := CASE WHEN NEW.status = 'revoked' THEN clock_timestamp() ELSE NULL END;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER telephony_numbers_guard BEFORE INSERT OR UPDATE ON telephony_numbers
  FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_numbers_guard();

-- Sesjoner: (1) opprettes i starttilstanden med versjon 1; (2) identiteten, motparten, formålet og bevisene er uforanderlige; settes-en-gang-feltene endres aldri etterpå; nummer og manus kan kun FJERNES;
-- (3) hver endring øker versjonen med nøyaktig 1 (dermed en hendelse); (4) en terminal sesjon endres aldri (kun identitetsrettingen); (5) nødflaggene går aldri tilbake; (6) `closed_at` er databasens.
CREATE FUNCTION jarvis_telephony_call_sessions_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version IS DISTINCT FROM 1 OR NEW.state IS DISTINCT FROM (CASE NEW.direction WHEN 'outbound' THEN 'queued' ELSE 'ringing' END)
       OR NEW.closed_at IS NOT NULL OR NEW.end_reason IS NOT NULL OR NEW.emergency OR NEW.automation_stopped OR NEW.comms_log_id IS NOT NULL THEN
      RAISE EXCEPTION 'telephony_call_must_start_fresh' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF (NEW.call_id, NEW.tenant_id, NEW.memory_space_id, NEW.direction, NEW.number_id, NEW.idempotency_key, NEW.request_digest, NEW.remote_hash, NEW.remote_hint, NEW.purpose, NEW.purpose_basis, NEW.purpose_basis_note,
      NEW.content_sha256, NEW.marketing_check, NEW.callback_of, NEW.actor_person_id, NEW.task_id, NEW.session_id, NEW.source, NEW.created_at)
     IS DISTINCT FROM (OLD.call_id, OLD.tenant_id, OLD.memory_space_id, OLD.direction, OLD.number_id, OLD.idempotency_key, OLD.request_digest, OLD.remote_hash, OLD.remote_hint, OLD.purpose, OLD.purpose_basis, OLD.purpose_basis_note,
      OLD.content_sha256, OLD.marketing_check, OLD.callback_of, OLD.actor_person_id, OLD.task_id, OLD.session_id, OLD.source, OLD.created_at) THEN
    RAISE EXCEPTION 'telephony_call_identity_is_immutable' USING ERRCODE = '23514';
  END IF;
  IF (OLD.provider IS NOT NULL AND NEW.provider IS DISTINCT FROM OLD.provider)
     OR (OLD.provider_call_id IS NOT NULL AND NEW.provider_call_id IS DISTINCT FROM OLD.provider_call_id)
     OR (OLD.comms_log_id IS NOT NULL AND NEW.comms_log_id IS DISTINCT FROM OLD.comms_log_id)
     OR (NEW.remote_e164 IS NOT NULL AND NEW.remote_e164 IS DISTINCT FROM OLD.remote_e164)
     OR (NEW.script IS NOT NULL AND NEW.script IS DISTINCT FROM OLD.script) THEN
    RAISE EXCEPTION 'telephony_call_field_is_set_once' USING ERRCODE = '23514';
  END IF;
  IF (OLD.emergency AND NOT NEW.emergency) OR (OLD.automation_stopped AND NOT NEW.automation_stopped) THEN
    RAISE EXCEPTION 'telephony_call_emergency_is_sticky' USING ERRCODE = '23514';
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'telephony_call_version_must_advance_by_one' USING ERRCODE = '23514';
  END IF;
  IF OLD.state IN ('completed', 'transferred', 'failed', 'canceled', 'expired')
     AND (pg_catalog.to_jsonb(NEW) - 'version' - 'updated_at' - 'identity_id' - 'identity_confidence') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'version' - 'updated_at' - 'identity_id' - 'identity_confidence') THEN
    RAISE EXCEPTION 'telephony_call_is_terminal' USING ERRCODE = '23514';
  END IF;
  IF NEW.state IN ('completed', 'transferred', 'failed', 'canceled', 'expired') AND OLD.state NOT IN ('completed', 'transferred', 'failed', 'canceled', 'expired') THEN
    NEW.closed_at := clock_timestamp();
  ELSIF NEW.closed_at IS DISTINCT FROM OLD.closed_at THEN
    RAISE EXCEPTION 'telephony_call_closed_at_is_db_owned' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER telephony_call_sessions_guard BEFORE INSERT OR UPDATE ON telephony_call_sessions
  FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_call_sessions_guard();

-- Hendelser: tidspunkt, transaksjons-id og løpenummer settes av databasen; hendelsen MÅ beskrive sesjonens FAKTISKE tilstand og retning og kjede seg på forrige hendelse.
CREATE FUNCTION jarvis_telephony_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur_state     text;
  cur_direction text;
  last_to       text;
  last_seq      integer;
BEGIN
  NEW.occurred_at := clock_timestamp();
  NEW.txid := txid_current();
  SELECT s.state, s.direction INTO cur_state, cur_direction FROM telephony_call_sessions s WHERE s.tenant_id = NEW.tenant_id AND s.call_id = NEW.call_id;
  IF cur_state IS NOT NULL AND (cur_state IS DISTINCT FROM NEW.to_state OR cur_direction IS DISTINCT FROM NEW.direction) THEN
    RAISE EXCEPTION 'telephony_event_state_mismatch' USING ERRCODE = '23514';
  END IF;
  SELECT e.to_state, e.seq INTO last_to, last_seq FROM telephony_call_session_events e WHERE e.tenant_id = NEW.tenant_id AND e.call_id = NEW.call_id ORDER BY e.seq DESC LIMIT 1;
  IF NEW.from_state IS DISTINCT FROM last_to THEN
    RAISE EXCEPTION 'telephony_event_chain_broken' USING ERRCODE = '23514';
  END IF;
  NEW.seq := COALESCE(last_seq, 0) + 1;
  RETURN NEW;
END
$$;
CREATE TRIGGER telephony_call_session_events_insert_guard BEFORE INSERT ON telephony_call_session_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_events_insert_guard();

-- Utsatt til commit: hver opprettelse og endring av en sesjon har en hendelse fra SAMME transaksjon, og `state`/`version` er lik siste hendelses `to_state`/`seq` (historikken og tilstanden kan aldri skille lag).
CREATE FUNCTION jarvis_telephony_consistency() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur_state   text;
  cur_version integer;
  last_to     text;
  last_seq    integer;
  last_txid   bigint;
BEGIN
  SELECT s.state, s.version INTO cur_state, cur_version FROM telephony_call_sessions s WHERE s.tenant_id = NEW.tenant_id AND s.call_id = NEW.call_id;
  IF cur_state IS NULL THEN
    -- Enten slettet av en slette-/ryddetransaksjon, eller usynlig fordi konteksten er byttet (det siste ville sluppet endringen forbi kontrollen).
    IF pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' OR pg_catalog.current_setting('jarvis.telephony_retention', true) = 'true' THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'telephony_call_not_visible_at_commit' USING ERRCODE = '23514';
  END IF;
  SELECT e.to_state, e.seq, e.txid INTO last_to, last_seq, last_txid FROM telephony_call_session_events e WHERE e.tenant_id = NEW.tenant_id AND e.call_id = NEW.call_id ORDER BY e.seq DESC LIMIT 1;
  IF last_to IS DISTINCT FROM cur_state OR last_seq IS DISTINCT FROM cur_version OR last_txid IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'telephony_history_out_of_step' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER telephony_call_sessions_consistency_trg
  AFTER INSERT OR UPDATE ON telephony_call_sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_consistency();
CREATE CONSTRAINT TRIGGER telephony_call_session_events_consistency_trg
  AFTER INSERT ON telephony_call_session_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_telephony_consistency();
