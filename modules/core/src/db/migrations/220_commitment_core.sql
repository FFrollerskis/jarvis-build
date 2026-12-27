-- WP-JX3a del a1 (HF5 JX-3): forpliktelseskjernen: skjema og databasevakter for forpliktelsesmotoren. EXPAND-ONLY (forover-only: kun nye tabeller og funksjoner; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data).
-- Status: BUILT_UNWIRED. Ingen flagg, ingen komposisjonsrot og ingen importør i apps/*: tabellene står ubrukt til en senere del kobler motoren inn.
--
-- HVA: `commitment_items` er motorens tilstand (ni tilstander), `commitment_events` den append-only historikken (en rad per hendelse, med (fra > til : type) i en lukket liste), `commitment_source_links` pekerne til kildene
-- forpliktelsen kommer fra (ingen fremmednøkkel til kildetabellene: en slettet kilde blir en markert lenke, aldri en tapt forpliktelse) og `commitment_command_keys` idempotensregnskapet (svaret hver nøkkel har fått).
-- Tittelen er persondata og står KUN i `commitment_items.title`; de andre tre tabellene har ingen fritekstkolonner.
--
-- Klassifisering (MC8a): alle fire ORG_OWNED (tenant + memory space). RLS FORCE med WITH CHECK på tenant og en RESTRICTIVE romregel (`jarvis.memory_spaces`). Ingen SECURITY DEFINER; hver funksjon har sin EGEN `SET search_path` (WP-SHADOW1).
-- Rettigheter (minste privilegium): items SELECT/INSERT/DELETE og UPDATE kun av forløpsfeltene (tittel, sensitivitet og øvrig innhold har ingen hendelsestype og kan ikke endres av runtime-rollen: ingen endring uten historikk);
-- events og command_keys SELECT/INSERT/DELETE (aldri UPDATE); links SELECT/INSERT/DELETE og UPDATE kun av projeksjonsfeltene (en lenke kan aldri pekes om).
-- DELETE er nektet av trigger utenom en erasure-transaksjon (`jarvis.erasure_in_progress = 'true'`, samme mønster som 190); TRUNCATE nektes. Vernet stopper utilsiktet og feilaktig sletting: en forbindelse med fri SQL kan selv sette GUC-en (dokumentert avgrensning).
--
-- Konsistens (utsatt til commit): hver opprettelse og hvert tilstandsskifte krever en hendelsesrad fra SAMME transaksjon, og `commitment_items.version`/`state` er alltid lik siste hendelses `seq`/`to_state`. Endring av
-- `state`, `due_at` eller `snoozed_until` krever at versjonen øker (dermed en ny hendelse): ingen omplanlegging uten historikk. `completed` og `cancelled` er terminale (kun versjon og `updated_at` kan endres).
-- Er forpliktelsen usynlig når kontrollen kjører (tenant- eller romkonteksten byttet i transaksjonen), avvises den; bare en slettetransaksjon er unntatt.
--
-- Den lukkede overgangstabellen speiler `COMMITMENT_TRANSITIONS` i `modules/commitments/src/contract.ts` (en test genererer CHECK-teksten fra TS og sammenligner). En endring kommer som en ny migrasjon, aldri som redigering av denne.
--
-- Rollback: forover-only. Eldre kode ignorerer tabellene. Se docs/runbooks/WPJX3A_COMMITMENTS.md.

-- jarvis-class: commitment_items ORG_OWNED
CREATE TABLE commitment_items (
  commitment_id        text             NOT NULL,
  tenant_id            text             NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id      text             NOT NULL,
  kind                 text             NOT NULL,
  owner_person_id      text             NOT NULL,
  subject_kind         text,
  subject_id           text,
  -- Persondata: KUN her. Aldri kopiert til hendelser, lenker, revisjonsrader, nyttelaster eller logger.
  title                text             NOT NULL,
  due_at               timestamptz,
  state                text             NOT NULL DEFAULT 'pending',
  priority             text             NOT NULL DEFAULT 'normal',
  provenance           text             NOT NULL,
  confidence           double precision,
  sensitivity          text             NOT NULL DEFAULT 'PRIVATE',
  snoozed_until        timestamptz,
  -- Settes av databasen når raden blir terminal.
  closed_at            timestamptz,
  closed_reason        text,
  created_by_person_id text             NOT NULL,
  task_id              text,
  session_id           text,
  -- Lik `seq` på forpliktelsens siste hendelse (utsatt kontroll under).
  version              integer          NOT NULL DEFAULT 1,
  created_at           timestamptz      NOT NULL DEFAULT clock_timestamp(),
  updated_at           timestamptz      NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, commitment_id),
  CONSTRAINT commitment_items_space_key UNIQUE (tenant_id, commitment_id, memory_space_id),
  CONSTRAINT commitment_items_id_ck CHECK (commitment_id ~ '^cmt_[a-z2-7]{26}$'),
  CONSTRAINT commitment_items_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'health', 'home', 'guest', 'shared')),
  CONSTRAINT commitment_items_kind_ck CHECK (kind IN ('commitment', 'standalone_reminder')),
  CONSTRAINT commitment_items_owner_ck CHECK (owner_person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT commitment_items_creator_ck CHECK (created_by_person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- NULL-sikre CHECK-er (en CHECK består ved NULL): uttrykk over nullbare kolonner er pakket i COALESCE.
  CONSTRAINT commitment_items_subject_ck CHECK (COALESCE(
    (subject_kind IS NULL AND subject_id IS NULL)
    OR (subject_kind IN ('person', 'contact', 'company', 'project') AND subject_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'), false)),
  CONSTRAINT commitment_items_title_ck CHECK (char_length(title) BETWEEN 1 AND 300 AND title ~ '\S'),
  CONSTRAINT commitment_items_due_ck CHECK (due_at IS NULL OR isfinite(due_at)),
  CONSTRAINT commitment_items_state_ck CHECK (state IN ('pending', 'scheduled', 'triggered', 'delivered', 'acknowledged', 'snoozed', 'completed', 'cancelled', 'failed')),
  CONSTRAINT commitment_items_priority_ck CHECK (priority IN ('low', 'normal', 'high')),
  CONSTRAINT commitment_items_provenance_ck CHECK (provenance IN ('explicit', 'deterministic', 'ai_assisted')),
  -- Konfidens (0..1) er påkrevd når opphavet ikke er eksplisitt. NaN avvises av `<= 1`.
  CONSTRAINT commitment_items_confidence_ck CHECK (COALESCE(
    CASE WHEN confidence IS NULL THEN provenance = 'explicit' ELSE confidence >= 0 AND confidence <= 1 END, false)),
  CONSTRAINT commitment_items_sensitivity_ck CHECK (sensitivity IN ('PUBLIC_OR_LOW_SENSITIVITY', 'PRIVATE', 'BUSINESS_CONFIDENTIAL', 'SECRET_RESTRICTED')),
  CONSTRAINT commitment_items_snooze_ck CHECK ((state = 'snoozed') = (snoozed_until IS NOT NULL) AND (snoozed_until IS NULL OR isfinite(snoozed_until))),
  CONSTRAINT commitment_items_closed_ck CHECK (COALESCE(
    CASE
      WHEN state = 'completed' THEN closed_at IS NOT NULL AND closed_reason IN ('owner_completed', 'source_completed', 'imported_completed')
      WHEN state = 'cancelled' THEN closed_at IS NOT NULL AND closed_reason IN ('owner_cancelled', 'source_cancelled', 'source_dismissed', 'wrongly_created', 'duplicate', 'imported_cancelled')
      ELSE closed_at IS NULL AND closed_reason IS NULL
    END, false)),
  CONSTRAINT commitment_items_version_ck CHECK (version >= 1),
  CONSTRAINT commitment_items_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT commitment_items_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
CREATE INDEX commitment_items_open_idx ON commitment_items (tenant_id, memory_space_id, due_at) WHERE state NOT IN ('completed', 'cancelled');
CREATE INDEX commitment_items_owner_idx ON commitment_items (tenant_id, owner_person_id);
CREATE INDEX commitment_items_subject_idx ON commitment_items (tenant_id, subject_kind, subject_id) WHERE subject_kind IS NOT NULL;

-- jarvis-class: commitment_events ORG_OWNED
CREATE TABLE commitment_events (
  event_id        text        NOT NULL,
  tenant_id       text        NOT NULL REFERENCES tenants (tenant_id),
  commitment_id   text        NOT NULL,
  memory_space_id text        NOT NULL,
  -- Satt av databasen: neste nummer for forpliktelsen.
  seq             integer     NOT NULL DEFAULT 0,
  from_state      text,
  to_state        text        NOT NULL,
  event_type      text        NOT NULL,
  actor_kind      text        NOT NULL,
  actor_person_id text,
  channel         text        NOT NULL,
  -- Lukket årsakskodeliste (speiler `COMMITMENT_REASON_CODES`). Aldri fritekst.
  reason_code     text        NOT NULL,
  idempotency_key text        NOT NULL,
  -- sha256 (hex) over den kanoniske kommandoen: samme nøkkel med et ANNET innhold avvises. Aldri selve innholdet.
  request_digest  text        NOT NULL,
  task_id         text,
  session_id      text,
  txid            bigint      NOT NULL DEFAULT txid_current(),
  occurred_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT commitment_events_seq_key UNIQUE (tenant_id, commitment_id, seq),
  CONSTRAINT commitment_events_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT commitment_events_item_fk FOREIGN KEY (tenant_id, commitment_id, memory_space_id) REFERENCES commitment_items (tenant_id, commitment_id, memory_space_id),
  CONSTRAINT commitment_events_id_ck CHECK (event_id ~ '^cme_[a-z2-7]{26}$'),
  CONSTRAINT commitment_events_seq_ck CHECK (seq >= 1),
  CONSTRAINT commitment_events_from_ck CHECK (from_state IS NULL OR from_state IN ('pending', 'scheduled', 'triggered', 'delivered', 'acknowledged', 'snoozed', 'completed', 'cancelled', 'failed')),
  CONSTRAINT commitment_events_to_ck CHECK (to_state IN ('pending', 'scheduled', 'triggered', 'delivered', 'acknowledged', 'snoozed', 'completed', 'cancelled', 'failed')),
  CONSTRAINT commitment_events_type_ck CHECK (event_type IN (
    'created', 'scheduled', 'rescheduled', 'triggered', 'delivered', 'delivery_failed', 'delivery_unknown', 'acknowledged', 'snoozed', 'snooze_expired',
    'escalated', 'caught_up', 'expired', 'completed', 'cancelled', 'source_linked', 'source_closed', 'source_rescheduled', 'source_gone', 'conflict_recorded'
  )),
  CONSTRAINT commitment_events_actor_ck CHECK (actor_kind IN ('owner', 'system', 'source_sync')),
  CONSTRAINT commitment_events_person_ck CHECK (actor_person_id IS NULL OR actor_person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT commitment_events_owner_person_ck CHECK (actor_kind <> 'owner' OR actor_person_id IS NOT NULL),
  CONSTRAINT commitment_events_channel_ck CHECK (channel IN ('web', 'phone', 'watch', 'voice', 'telegram', 'system')),
  CONSTRAINT commitment_events_reason_ck CHECK (reason_code IN (
    'owner_request', 'system_action', 'source_import', 'legacy_import', 'due_time_set', 'new_occurrence', 'due_reached', 'delivery_confirmed', 'channel_unavailable', 'send_failed', 'attempts_exhausted',
    'outcome_uncertain', 'snooze_elapsed', 'not_acknowledged', 'downtime_catch_up', 'stale_overdue', 'source_sync', 'source_due_changed', 'source_deleted', 'terminal_mismatch',
    'owner_completed', 'source_completed', 'imported_completed', 'owner_cancelled', 'source_cancelled', 'source_dismissed', 'wrongly_created', 'duplicate', 'imported_cancelled'
  )),
  CONSTRAINT commitment_events_key_ck CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'),
  CONSTRAINT commitment_events_digest_ck CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT commitment_events_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT commitment_events_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- Kun LOVLIGE (fra > til : type)-trippler. Opprettelsen har tom fra-tilstand. `s>s` er en hendelse uten tilstandsendring.
  CONSTRAINT commitment_events_transition_ck CHECK (
    (COALESCE(from_state, '') || '>' || to_state || ':' || event_type) = ANY (ARRAY[
      -- created
      '>pending:created',
      -- scheduled
      'pending>scheduled:scheduled', 'delivered>scheduled:scheduled', 'acknowledged>scheduled:scheduled', 'failed>scheduled:scheduled',
      -- rescheduled
      'scheduled>scheduled:rescheduled', 'delivered>scheduled:rescheduled', 'acknowledged>scheduled:rescheduled', 'snoozed>scheduled:rescheduled', 'failed>scheduled:rescheduled',
      -- triggered
      'scheduled>triggered:triggered',
      -- delivered
      'triggered>delivered:delivered',
      -- delivery_failed
      'scheduled>failed:delivery_failed', 'triggered>failed:delivery_failed', 'triggered>triggered:delivery_failed',
      -- delivery_unknown
      'triggered>triggered:delivery_unknown',
      -- acknowledged
      'delivered>acknowledged:acknowledged',
      -- snoozed
      'scheduled>snoozed:snoozed', 'triggered>snoozed:snoozed', 'delivered>snoozed:snoozed', 'acknowledged>snoozed:snoozed', 'snoozed>snoozed:snoozed',
      -- snooze_expired
      'snoozed>scheduled:snooze_expired',
      -- escalated
      'delivered>scheduled:escalated', 'acknowledged>scheduled:escalated', 'failed>scheduled:escalated',
      -- caught_up
      'scheduled>scheduled:caught_up', 'triggered>triggered:caught_up', 'delivered>scheduled:caught_up', 'acknowledged>scheduled:caught_up', 'failed>scheduled:caught_up', 'snoozed>scheduled:caught_up',
      -- expired
      'scheduled>scheduled:expired', 'scheduled>failed:expired', 'triggered>triggered:expired', 'triggered>failed:expired',
      -- completed
      'pending>completed:completed', 'scheduled>completed:completed', 'triggered>completed:completed', 'delivered>completed:completed', 'acknowledged>completed:completed', 'snoozed>completed:completed', 'failed>completed:completed',
      -- cancelled
      'pending>cancelled:cancelled', 'scheduled>cancelled:cancelled', 'triggered>cancelled:cancelled', 'delivered>cancelled:cancelled', 'acknowledged>cancelled:cancelled', 'snoozed>cancelled:cancelled', 'failed>cancelled:cancelled',
      -- source_linked
      'pending>pending:source_linked', 'scheduled>scheduled:source_linked', 'triggered>triggered:source_linked', 'delivered>delivered:source_linked', 'acknowledged>acknowledged:source_linked',
      'snoozed>snoozed:source_linked', 'completed>completed:source_linked', 'cancelled>cancelled:source_linked', 'failed>failed:source_linked',
      -- source_closed
      'pending>completed:source_closed', 'scheduled>completed:source_closed', 'triggered>completed:source_closed', 'delivered>completed:source_closed', 'acknowledged>completed:source_closed', 'snoozed>completed:source_closed', 'failed>completed:source_closed',
      'pending>cancelled:source_closed', 'scheduled>cancelled:source_closed', 'triggered>cancelled:source_closed', 'delivered>cancelled:source_closed', 'acknowledged>cancelled:source_closed', 'snoozed>cancelled:source_closed', 'failed>cancelled:source_closed',
      -- source_rescheduled
      'pending>pending:source_rescheduled', 'scheduled>scheduled:source_rescheduled', 'triggered>triggered:source_rescheduled', 'delivered>delivered:source_rescheduled', 'acknowledged>acknowledged:source_rescheduled',
      'snoozed>snoozed:source_rescheduled', 'failed>failed:source_rescheduled', 'delivered>scheduled:source_rescheduled', 'acknowledged>scheduled:source_rescheduled', 'snoozed>scheduled:source_rescheduled',
      'failed>scheduled:source_rescheduled',
      -- source_gone
      'pending>pending:source_gone', 'scheduled>scheduled:source_gone', 'triggered>triggered:source_gone', 'delivered>delivered:source_gone', 'acknowledged>acknowledged:source_gone',
      'snoozed>snoozed:source_gone', 'completed>completed:source_gone', 'cancelled>cancelled:source_gone', 'failed>failed:source_gone',
      -- conflict_recorded
      'pending>pending:conflict_recorded', 'scheduled>scheduled:conflict_recorded', 'triggered>triggered:conflict_recorded', 'delivered>delivered:conflict_recorded', 'acknowledged>acknowledged:conflict_recorded',
      'snoozed>snoozed:conflict_recorded', 'completed>completed:conflict_recorded', 'cancelled>cancelled:conflict_recorded', 'failed>failed:conflict_recorded'
    ]::text[])
  )
);
CREATE INDEX commitment_events_item_idx ON commitment_events (tenant_id, commitment_id, memory_space_id);

-- jarvis-class: commitment_source_links ORG_OWNED
CREATE TABLE commitment_source_links (
  link_id          text        NOT NULL,
  tenant_id        text        NOT NULL REFERENCES tenants (tenant_id),
  commitment_id    text        NOT NULL,
  memory_space_id  text        NOT NULL,
  source_kind      text        NOT NULL,
  source_id        text        NOT NULL,
  role             text        NOT NULL,
  projection_state text        NOT NULL DEFAULT 'in_sync',
  -- Sist sett kildestatus (kort kode, aldri fritekst) og når.
  last_seen_status text,
  last_seen_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, link_id),
  CONSTRAINT commitment_source_links_source_key UNIQUE (tenant_id, source_kind, source_id),
  CONSTRAINT commitment_source_links_item_fk FOREIGN KEY (tenant_id, commitment_id, memory_space_id) REFERENCES commitment_items (tenant_id, commitment_id, memory_space_id),
  CONSTRAINT commitment_source_links_id_ck CHECK (link_id ~ '^cml_[a-z2-7]{26}$'),
  CONSTRAINT commitment_source_links_kind_ck CHECK (source_kind IN ('business_followup', 'business_open_loop', 'comms_meeting_commitment', 'legacy_commitment', 'memory_item', 'manual')),
  CONSTRAINT commitment_source_links_source_ck CHECK (source_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT commitment_source_links_role_ck CHECK (role IN ('state_source', 'provenance')),
  -- Minne er forklaring, aldri tilstandskilde.
  CONSTRAINT commitment_source_links_memory_ck CHECK (source_kind <> 'memory_item' OR role = 'provenance'),
  CONSTRAINT commitment_source_links_projection_ck CHECK (projection_state IN ('in_sync', 'writeback_pending', 'conflict', 'source_gone')),
  CONSTRAINT commitment_source_links_seen_ck CHECK ((last_seen_status IS NULL OR last_seen_status ~ '^[a-z][a-z_]{0,31}$') AND (last_seen_at IS NULL OR isfinite(last_seen_at)))
);
CREATE UNIQUE INDEX commitment_source_links_one_state_source ON commitment_source_links (tenant_id, commitment_id) WHERE role = 'state_source';
CREATE INDEX commitment_source_links_item_idx ON commitment_source_links (tenant_id, commitment_id, memory_space_id);

-- Idempotensregnskapet: en rad per nøkkel som har fått et vellykket svar, med svaret. `already_done` skriver ingen hendelse, men nøkkelen må huskes: ellers kunne samme nøkkel bli UTFØRT senere, når tilstanden er en annen
-- (L10). Avslag huskes ikke. Ingen fritekst; aldri UPDATE; DELETE bare i en slettetransaksjon.
-- jarvis-class: commitment_command_keys ORG_OWNED
CREATE TABLE commitment_command_keys (
  tenant_id       text        NOT NULL REFERENCES tenants (tenant_id),
  idempotency_key text        NOT NULL,
  commitment_id   text        NOT NULL,
  memory_space_id text        NOT NULL,
  request_digest  text        NOT NULL,
  outcome         text        NOT NULL,
  -- Svaret kalleren fikk (tilstand og versjon da), ikke dagens tilstand.
  state           text        NOT NULL,
  version         integer     NOT NULL,
  actor_kind      text        NOT NULL,
  actor_person_id text,
  channel         text        NOT NULL,
  task_id         text,
  session_id      text,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT commitment_command_keys_pkey PRIMARY KEY (tenant_id, idempotency_key),
  CONSTRAINT commitment_command_keys_item_fk FOREIGN KEY (tenant_id, commitment_id, memory_space_id) REFERENCES commitment_items (tenant_id, commitment_id, memory_space_id),
  CONSTRAINT commitment_command_keys_key_ck CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'),
  CONSTRAINT commitment_command_keys_digest_ck CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT commitment_command_keys_outcome_ck CHECK (outcome IN ('applied', 'already_done')),
  CONSTRAINT commitment_command_keys_state_ck CHECK (state IN ('pending', 'scheduled', 'triggered', 'delivered', 'acknowledged', 'snoozed', 'completed', 'cancelled', 'failed')),
  CONSTRAINT commitment_command_keys_version_ck CHECK (version >= 1),
  CONSTRAINT commitment_command_keys_actor_ck CHECK (actor_kind IN ('owner', 'system', 'source_sync')),
  CONSTRAINT commitment_command_keys_person_ck CHECK (actor_person_id IS NULL OR actor_person_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT commitment_command_keys_owner_person_ck CHECK (actor_kind <> 'owner' OR actor_person_id IS NOT NULL),
  CONSTRAINT commitment_command_keys_channel_ck CHECK (channel IN ('web', 'phone', 'watch', 'voice', 'telegram', 'system')),
  CONSTRAINT commitment_command_keys_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT commitment_command_keys_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
CREATE INDEX commitment_command_keys_item_idx ON commitment_command_keys (tenant_id, commitment_id, memory_space_id);

-- RLS: tenant (USING + WITH CHECK) og en RESTRICTIVE romregel.
ALTER TABLE commitment_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE commitment_items FORCE ROW LEVEL SECURITY;
CREATE POLICY commitment_items_tenant ON commitment_items
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY commitment_items_space ON commitment_items AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE commitment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE commitment_events FORCE ROW LEVEL SECURITY;
CREATE POLICY commitment_events_tenant ON commitment_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY commitment_events_space ON commitment_events AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE commitment_source_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE commitment_source_links FORCE ROW LEVEL SECURITY;
CREATE POLICY commitment_source_links_tenant ON commitment_source_links
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY commitment_source_links_space ON commitment_source_links AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

ALTER TABLE commitment_command_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE commitment_command_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY commitment_command_keys_tenant ON commitment_command_keys
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY commitment_command_keys_space ON commitment_command_keys AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

REVOKE ALL ON TABLE commitment_items FROM PUBLIC;
REVOKE ALL ON TABLE commitment_items FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, DELETE ON commitment_items TO jarvis_app;
-- Kun forløpsfeltene (de fem tjenesten skriver): en ny tittel eller sensitivitet har ingen hendelse og ville skjedd uten historikk (kolonnegrant). `updated_at` og `closed_at` settes av triggeren.
GRANT UPDATE (state, due_at, snoozed_until, closed_reason, version) ON commitment_items TO jarvis_app;
REVOKE ALL ON TABLE commitment_events FROM PUBLIC;
REVOKE ALL ON TABLE commitment_events FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, DELETE ON commitment_events TO jarvis_app;
REVOKE ALL ON TABLE commitment_source_links FROM PUBLIC;
REVOKE ALL ON TABLE commitment_source_links FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, DELETE ON commitment_source_links TO jarvis_app;
-- Kun projeksjonsfeltene: en lenke kan aldri flyttes til en annen forpliktelse, kilde eller rolle (kolonnegrant).
GRANT UPDATE (projection_state, last_seen_status, last_seen_at, updated_at) ON commitment_source_links TO jarvis_app;
REVOKE ALL ON TABLE commitment_command_keys FROM PUBLIC;
REVOKE ALL ON TABLE commitment_command_keys FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT, DELETE ON commitment_command_keys TO jarvis_app;

-- DELETE kun i en erasure-transaksjon (transaksjonslokal GUC satt av ErasureService). TRUNCATE og UPDATE av hendelser og nøkler aldri.
CREATE FUNCTION jarvis_commitment_delete_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'commitment_delete_forbidden: %', TG_TABLE_NAME USING ERRCODE = '23514';
END
$$;
CREATE FUNCTION jarvis_commitment_forbid() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'commitment_change_forbidden: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER commitment_items_delete_guard BEFORE DELETE ON commitment_items
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_delete_guard();
CREATE TRIGGER commitment_events_delete_guard BEFORE DELETE ON commitment_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_delete_guard();
CREATE TRIGGER commitment_source_links_delete_guard BEFORE DELETE ON commitment_source_links
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_delete_guard();
CREATE TRIGGER commitment_command_keys_delete_guard BEFORE DELETE ON commitment_command_keys
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_delete_guard();
CREATE TRIGGER commitment_events_no_update BEFORE UPDATE ON commitment_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_forbid();
CREATE TRIGGER commitment_command_keys_no_update BEFORE UPDATE ON commitment_command_keys
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_forbid();
CREATE TRIGGER commitment_items_no_truncate BEFORE TRUNCATE ON commitment_items
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_commitment_forbid();
CREATE TRIGGER commitment_events_no_truncate BEFORE TRUNCATE ON commitment_events
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_commitment_forbid();
CREATE TRIGGER commitment_source_links_no_truncate BEFORE TRUNCATE ON commitment_source_links
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_commitment_forbid();
CREATE TRIGGER commitment_command_keys_no_truncate BEFORE TRUNCATE ON commitment_command_keys
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_commitment_forbid();
ALTER TABLE commitment_items ENABLE ALWAYS TRIGGER commitment_items_delete_guard;
ALTER TABLE commitment_events ENABLE ALWAYS TRIGGER commitment_events_delete_guard;
ALTER TABLE commitment_source_links ENABLE ALWAYS TRIGGER commitment_source_links_delete_guard;
ALTER TABLE commitment_events ENABLE ALWAYS TRIGGER commitment_events_no_update;
ALTER TABLE commitment_items ENABLE ALWAYS TRIGGER commitment_items_no_truncate;
ALTER TABLE commitment_events ENABLE ALWAYS TRIGGER commitment_events_no_truncate;
ALTER TABLE commitment_source_links ENABLE ALWAYS TRIGGER commitment_source_links_no_truncate;
ALTER TABLE commitment_command_keys ENABLE ALWAYS TRIGGER commitment_command_keys_delete_guard;
ALTER TABLE commitment_command_keys ENABLE ALWAYS TRIGGER commitment_command_keys_no_update;
ALTER TABLE commitment_command_keys ENABLE ALWAYS TRIGGER commitment_command_keys_no_truncate;

-- En forpliktelse opprettes ALLTID som `pending` med versjon 1 og uten utsettelse/lukking; tidsstemplene settes av databasen.
CREATE FUNCTION jarvis_commitment_items_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state IS DISTINCT FROM 'pending' OR NEW.version IS DISTINCT FROM 1 OR NEW.snoozed_until IS NOT NULL OR NEW.closed_at IS NOT NULL OR NEW.closed_reason IS NOT NULL THEN
    RAISE EXCEPTION 'commitment_must_be_created_pending: %', NEW.commitment_id USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  NEW.updated_at := NEW.created_at;
  RETURN NEW;
END
$$;
CREATE TRIGGER commitment_items_insert_guard BEFORE INSERT ON commitment_items
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_items_insert_guard();

-- Oppdatering: (1) identiteten er uforanderlig (også eieren: den styrer hvem en personsletting treffer); (2) en terminal forpliktelse endres aldri (kun versjon og `updated_at`); (3) versjonen øker med høyst 1, og endring av tilstand, forfall eller utsettelse KREVER at den øker;
-- (4) `closed_at` er databasens (satt ved overgang til terminal).
CREATE FUNCTION jarvis_commitment_items_update_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.commitment_id, NEW.tenant_id, NEW.memory_space_id, NEW.kind, NEW.owner_person_id, NEW.created_by_person_id, NEW.created_at, NEW.task_id, NEW.session_id)
     IS DISTINCT FROM (OLD.commitment_id, OLD.tenant_id, OLD.memory_space_id, OLD.kind, OLD.owner_person_id, OLD.created_by_person_id, OLD.created_at, OLD.task_id, OLD.session_id) THEN
    RAISE EXCEPTION 'commitment_identity_is_immutable: %', OLD.commitment_id USING ERRCODE = '23514';
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version AND NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'commitment_version_must_advance_by_one: %', OLD.commitment_id USING ERRCODE = '23514';
  END IF;
  IF OLD.state IN ('completed', 'cancelled') AND (pg_catalog.to_jsonb(NEW) - 'version' - 'updated_at') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'version' - 'updated_at') THEN
    RAISE EXCEPTION 'commitment_is_terminal: %', OLD.commitment_id USING ERRCODE = '23514';
  END IF;
  IF (NEW.state, NEW.due_at, NEW.snoozed_until) IS DISTINCT FROM (OLD.state, OLD.due_at, OLD.snoozed_until) AND NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'commitment_change_requires_new_version: %', OLD.commitment_id USING ERRCODE = '23514';
  END IF;
  IF NEW.state IN ('completed', 'cancelled') AND OLD.state NOT IN ('completed', 'cancelled') THEN
    NEW.closed_at := clock_timestamp();
  ELSIF NEW.closed_at IS DISTINCT FROM OLD.closed_at THEN
    RAISE EXCEPTION 'commitment_closed_at_is_db_owned: %', OLD.commitment_id USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER commitment_items_update_guard BEFORE UPDATE ON commitment_items
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_items_update_guard();

-- Hendelser: tidspunkt, transaksjons-id og løpenummer settes av databasen; hendelsen MÅ beskrive forpliktelsens FAKTISKE tilstand (`to_state`) og kjede seg på forrige hendelse (`from_state` = forrige `to_state`; den første har NULL).
CREATE FUNCTION jarvis_commitment_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur_state text;
  last_to   text;
  last_seq  integer;
BEGIN
  NEW.occurred_at := clock_timestamp();
  NEW.txid := txid_current();
  SELECT i.state INTO cur_state FROM commitment_items i WHERE i.tenant_id = NEW.tenant_id AND i.commitment_id = NEW.commitment_id;
  IF cur_state IS NOT NULL AND cur_state IS DISTINCT FROM NEW.to_state THEN
    RAISE EXCEPTION 'commitment_event_state_mismatch: %', NEW.commitment_id USING ERRCODE = '23514';
  END IF;
  SELECT e.to_state, e.seq INTO last_to, last_seq FROM commitment_events e WHERE e.tenant_id = NEW.tenant_id AND e.commitment_id = NEW.commitment_id ORDER BY e.seq DESC LIMIT 1;
  IF NEW.from_state IS DISTINCT FROM last_to THEN
    RAISE EXCEPTION 'commitment_event_chain_broken: %', NEW.commitment_id USING ERRCODE = '23514';
  END IF;
  NEW.seq := COALESCE(last_seq, 0) + 1;
  RETURN NEW;
END
$$;
CREATE TRIGGER commitment_events_insert_guard BEFORE INSERT ON commitment_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_events_insert_guard();

-- Utsatt til commit: (1) hver opprettelse og hvert tilstandsskifte har en hendelse fra SAMME transaksjon; (2) radens `state` og `version` er lik siste hendelses `to_state` og `seq` (historikken og tilstanden kan aldri skille lag).
CREATE FUNCTION jarvis_commitment_consistency() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur_state   text;
  cur_version integer;
  last_to     text;
  last_seq    integer;
BEGIN
  IF TG_TABLE_NAME = 'commitment_items' THEN
    IF TG_OP = 'INSERT' THEN
      IF NOT EXISTS (
        SELECT 1 FROM commitment_events e
         WHERE e.tenant_id = NEW.tenant_id AND e.commitment_id = NEW.commitment_id AND e.from_state IS NULL AND e.to_state = NEW.state AND e.event_type = 'created' AND e.txid = txid_current()
      ) THEN
        RAISE EXCEPTION 'commitment_created_without_event: %', NEW.commitment_id USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.state IS DISTINCT FROM OLD.state THEN
      IF NOT EXISTS (
        SELECT 1 FROM commitment_events e
         WHERE e.tenant_id = NEW.tenant_id AND e.commitment_id = NEW.commitment_id AND e.from_state = OLD.state AND e.to_state = NEW.state AND e.txid = txid_current()
      ) THEN
        RAISE EXCEPTION 'commitment_state_change_without_event: %', NEW.commitment_id USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  SELECT i.state, i.version INTO cur_state, cur_version FROM commitment_items i WHERE i.tenant_id = NEW.tenant_id AND i.commitment_id = NEW.commitment_id;
  IF cur_state IS NULL THEN
    -- Raden er enten slettet av en slettetransaksjon, eller usynlig fordi tenant- eller romkonteksten er byttet: det siste ville sluppet endringen forbi kontrollen.
    IF pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'commitment_not_visible_at_commit: %', NEW.commitment_id USING ERRCODE = '23514';
  END IF;
  SELECT e.to_state, e.seq INTO last_to, last_seq FROM commitment_events e WHERE e.tenant_id = NEW.tenant_id AND e.commitment_id = NEW.commitment_id ORDER BY e.seq DESC LIMIT 1;
  IF last_to IS DISTINCT FROM cur_state OR last_seq IS DISTINCT FROM cur_version THEN
    RAISE EXCEPTION 'commitment_history_out_of_step: %', NEW.commitment_id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER commitment_items_consistency_trg
  AFTER INSERT OR UPDATE ON commitment_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_consistency();
CREATE CONSTRAINT TRIGGER commitment_events_consistency_trg
  AFTER INSERT ON commitment_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_commitment_consistency();
