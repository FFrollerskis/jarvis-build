-- WP-MC13a (HF3 MC-13 del a): SECURITY EVENT PLANE - lager for normaliserte sikkerhetshendelser og varsler. Forward-safe (expand-only): to nye tabeller, ingen eksisterende tabell, kolonne eller funksjon endres.
-- DORMANT: tabellene er tomme og ingen kode skriver hit uten at flagget JARVIS_MC_SECEVENTS er eksakt `true`. Tabellene er TILLEGGSTABELLER: slått av (flagget AV + omstart) leser og skriver ingenting hit, og de kan stå urort.
--
-- Hendelsene er PROJEKSJONER/tillegg til policy-journalen (108) og incident-livssyklusen (096-098), ikke et konkurrerende tredje system: en produsent (senere hook-pakke) melder en normalisert hendelse hit i tillegg til sin egen
-- journal/revisjon; ingenting her erstatter `audit_events`, `policy_decisions` eller `incidents`.
--
-- security_events: APPEND-ONLY. UPDATE, DELETE og TRUNCATE avvises av trigger OGSAA for administrator/eier (triggerfunksjonene har laast `search_path`; WP-SHADOW1-regelen). Kun lukkede vokabularer, ingen fritekst:
-- hvert tekstfelt er en kodeliste eller en smal referanse (aktoer, enhet, korrelasjon); `detail` har lukkede noekler og en lengdegrense. CHECK-listene speiler `packages/contracts/src/security-event.ts` ordrett (en test sammenligner dem mot katalogen).
-- `recorded_at` stemples av databasen (kan ikke bakdateres av en skriver), og en hendelse mer enn 10 minutter frem i tid avvises.
-- Plattform-scope (`scope = 'platform'`: hemmelighetsanomali, sjekkpunktfeil): lagres i eierens SYSTEMTENANT (tenant_id = systemtenanten; scope-kolonnen skiller dem fra organisasjonens egne hendelser). Det finnes bevisst INGEN global tabell
-- runtime kan skrive og INGEN SECURITY DEFINER-funksjon: en ekte plattformplan-tabell med egen rolle er MC9 (DEFERRED). RLS-isolasjonen er den samme som for enhver ORG_OWNED-tabell.
-- RADTAK/OPPBEVARING: ingen automatisk sletting i MC13a (append-only evidens; oppbevaringsfrist og hash-kjede/signerte sjekkpunkter er MC13b og en eierbeslutning, jf. HF3 s12.4: tenantsletting skal ikke fjerne sikkerhetsbevis).
-- Veksten er avgrenset av recorderens flomvern (tak per tenant og handling per time, resten telles i ett flom-varsel), ikke av en databasegrense. FK mot `tenants` uten CASCADE: en hard tenant-sletting krever en bevisst admin-handling.
--
-- security_alerts: avledet av regelmotoren. Tilstandsmaskin open -> acknowledged -> resolved HAANDHEVET I DATABASEN (trigger): lineaer, ingen vei tilbake, `acknowledged` og `resolved` krever aktoer + aarsakskode, `resolved` er uforanderlig,
-- alvor/antall/vindusslutt/intensjoner kan bare gaa OPP, identitet (regel, noekkel, foerste hendelse, vindusstart) er uforanderlig, og ingen DELETE finnes. Dedupe: partiell unik indeks (tenant, noekkel) for ikke-loeste varsler, saa samme
-- situasjon aldri gir flere varsler (to samtidige hendelser som krysser terskelen gir noeyaktig ETT varsel). Varslings-bokholdet (`notified_at`, `notify_attempts`) er et transaksjonelt utboks-spor: et varsel som krever melding og ikke er
-- levert plukkes opp av `SecurityEventRecorder.dispatchPending` (ingen tapt melding ved krasj eller kanalfeil).
-- Aktoer-/enhetsreferanser (`actor_ref`, `device_ref`) er interne, ugjennomsiktige id-er (ikke navn), men er pseudonyme personopplysninger i klartekst, som `policy_decisions.person_id`: se docs/security/PROCESSING_INVENTORY.md og
-- erasure-baselinen (APPEND_ONLY_EVIDENCE: gjeldsregister, ikke en loesning).
-- Klassifisering og lint: docs/runbooks/WPMC8A_SCHEMA_CLASSIFICATION.md. Runbook: docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md.

-- jarvis-class: security_events ORG_OWNED
CREATE TABLE security_events (
  tenant_id       text NOT NULL REFERENCES tenants (tenant_id),
  event_id        text NOT NULL
    CONSTRAINT security_events_event_id_ck CHECK (event_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  scope           text NOT NULL
    CONSTRAINT security_events_scope_ck CHECK (scope IN ('org', 'platform')),
  action          text NOT NULL
    CONSTRAINT security_events_action_ck CHECK (action IN (
      'class_d.deny', 'class_d.replay', 'recovery.request', 'passkey.enroll', 'break_glass.start', 'break_glass.end', 'device.enroll', 'device.revoke', 'org.switch', 'tenant.escape_attempt',
      'secret.resolution_anomaly', 'finance.threshold', 'finance.new_payee', 'finance.cross_company', 'auth.login_failed', 'auth.step_up_failed', 'audit.checkpoint_failure', 'rate_limit.repeated_deny', 'plane.flood')),
  risk            text NOT NULL
    CONSTRAINT security_events_risk_ck CHECK (risk IN ('low', 'medium', 'high', 'critical')),
  reason          text NOT NULL
    CONSTRAINT security_events_reason_ck CHECK (reason IN (
      'policy_denied', 'nonce_replayed', 'approval_missing', 'approval_invalid', 'approval_expired', 'scope_mismatch', 'membership_missing', 'membership_inactive', 'step_up_required', 'step_up_failed',
      'credential_invalid', 'rate_limited', 'threshold_exceeded', 'new_recipient', 'cross_tenant', 'unusual_frequency', 'unusual_target', 'device_new', 'device_revoked_by_owner', 'device_revoked_by_system',
      'recovery_requested', 'passkey_added', 'emergency_access', 'checkpoint_missing', 'checkpoint_invalid', 'chain_broken', 'verification_failed', 'flood_suppressed', 'tenant_mismatch', 'secret_unavailable', 'other')),
  source          text NOT NULL
    CONSTRAINT security_events_source_ck CHECK (source IN (
      'policy_gateway', 'device_authority', 'org_session', 'connection_registry', 'secret_resolver', 'finance_gateway', 'identity_provider', 'break_glass', 'audit_verifier', 'watchdog', 'rate_limiter',
      'security_event_plane')),
  actor_kind      text NOT NULL
    CONSTRAINT security_events_actor_kind_ck CHECK (actor_kind IN ('person', 'system', 'service')),
  actor_ref       text NOT NULL
    CONSTRAINT security_events_actor_ref_ck CHECK (actor_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$'),
  device_ref      text
    CONSTRAINT security_events_device_ref_ck CHECK (device_ref IS NULL OR device_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$'),
  correlation_id  text NOT NULL
    CONSTRAINT security_events_correlation_ck CHECK (correlation_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  occurred_at     timestamptz NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  schema_version  smallint NOT NULL DEFAULT 1
    CONSTRAINT security_events_schema_version_ck CHECK (schema_version = 1),
  -- Lukkede noekler (kontrakten har de samme ti) og en lengdegrense. Verdiene valideres av kontrakten (og skannes for hemmeligheter) FOER lagring; databasen haandhever noeklene og stoerrelsen.
  detail          jsonb
    CONSTRAINT security_events_detail_ck CHECK (
      detail IS NULL OR (
        jsonb_typeof(detail) = 'object'
        AND (detail - ARRAY['attempts', 'window_seconds', 'limit_class', 'channel', 'target_kind', 'target_ref', 'suppressed_count', 'amount_minor', 'currency', 'device_kind']::text[]) = '{}'::jsonb
        AND octet_length(detail::text) <= 600)),
  PRIMARY KEY (tenant_id, event_id)
);
-- Vindusspoerringene (recorderen): per tenant og handling siste N minutter (regelvinduet), og per tenant siste N minutter paa DATABASENS lagringstid (flomvernet teller `recorded_at`, ikke produsentens `occurred_at`,
-- saa en produsent med baklengs-daterte hendelser ikke kommer forbi taket). Korrelasjonsindeksen er for etterforskning (hendelser som hoerer til samme jobb/spor).
CREATE INDEX security_events_tenant_action_time_idx ON security_events (tenant_id, action, occurred_at DESC);
CREATE INDEX security_events_tenant_time_idx ON security_events (tenant_id, occurred_at DESC);
CREATE INDEX security_events_tenant_recorded_idx ON security_events (tenant_id, recorded_at DESC);
CREATE INDEX security_events_tenant_correlation_idx ON security_events (tenant_id, correlation_id);

-- Fast `search_path` med `pg_temp` SIST i HVER funksjon (WP-SHADOW1-regelen: migrasjon 290 sin loekke kjoerer ikke paa nytt paa en eksisterende database).
CREATE FUNCTION security_events_forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: security_events tillater ikke %', TG_OP;
END;
$$;
CREATE TRIGGER security_events_no_update_delete
  BEFORE UPDATE OR DELETE ON security_events
  FOR EACH ROW EXECUTE FUNCTION security_events_forbid_mutation();
CREATE TRIGGER security_events_no_truncate
  BEFORE TRUNCATE ON security_events
  FOR EACH STATEMENT EXECUTE FUNCTION security_events_forbid_mutation();

-- `recorded_at` er databasens egen klokke (ikke bakdaterbar), og en hendelse mer enn 10 minutter frem i tid avvises (recorderen tillater 5 minutter).
CREATE FUNCTION security_events_stamp() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.recorded_at := pg_catalog.now();
  IF NEW.occurred_at > pg_catalog.now() + interval '10 minutes' THEN
    RAISE EXCEPTION 'security_events_future_event: occurred_at er mer enn 10 minutter frem i tid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER security_events_stamp_trg
  BEFORE INSERT ON security_events
  FOR EACH ROW EXECUTE FUNCTION security_events_stamp();

ALTER TABLE security_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_events FORCE ROW LEVEL SECURITY;
CREATE POLICY security_events_tenant ON security_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Kun lese og sette inn. Aldri UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT ON security_events TO jarvis_app;

-- jarvis-class: security_alerts ORG_OWNED
CREATE TABLE security_alerts (
  tenant_id              text NOT NULL REFERENCES tenants (tenant_id),
  alert_id               text NOT NULL
    CONSTRAINT security_alerts_alert_id_ck CHECK (alert_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  scope                  text NOT NULL
    CONSTRAINT security_alerts_scope_ck CHECK (scope IN ('org', 'platform')),
  rule_id                text NOT NULL
    CONSTRAINT security_alerts_rule_id_ck CHECK (rule_id IN (
      'class_d_repeated_deny', 'recovery_or_passkey', 'break_glass', 'device_change', 'device_enrollment_burst', 'org_switch_burst', 'tenant_escape_attempt', 'secret_resolution_anomaly', 'finance_signal',
      'auth_failures', 'audit_checkpoint_failure', 'rate_limit_repeated_deny', 'event_flood', 'unknown_event', 'channel_failure')),
  dedupe_key             text NOT NULL
    CONSTRAINT security_alerts_dedupe_key_ck CHECK (char_length(dedupe_key) BETWEEN 1 AND 400),
  severity               text NOT NULL
    CONSTRAINT security_alerts_severity_ck CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  state                  text NOT NULL DEFAULT 'open'
    CONSTRAINT security_alerts_state_ck CHECK (state IN ('open', 'acknowledged', 'resolved')),
  -- Svak peker (ingen FK): et varsel av ugyldig input har ingen lagret hendelse (nullstilt UUID), og en hendelse kan i teorien komme fra en nyere skriver.
  first_event_id         text NOT NULL
    CONSTRAINT security_alerts_first_event_id_ck CHECK (first_event_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  event_count            integer NOT NULL
    CONSTRAINT security_alerts_event_count_ck CHECK (event_count >= 1),
  window_start           timestamptz NOT NULL,
  window_end             timestamptz NOT NULL,
  minimum_response       text[] NOT NULL
    CONSTRAINT security_alerts_minimum_response_ck CHECK (
      cardinality(minimum_response) BETWEEN 1 AND 9
      AND minimum_response <@ ARRAY['rate_limit', 'notify_owner', 'notify_security_channel', 'pause_class_d', 'preserve_evidence', 'elevate_risk', 'session_review', 'deny_scope_mismatch', 'health_alert']::text[]),
  -- Utledet av triggeren fra `minimum_response` (kan ikke forfalskes): krever varselet en melding til en eier eller den uavhengige kanalen?
  notify_required        boolean NOT NULL DEFAULT false,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  acknowledged_at        timestamptz,
  acknowledged_by_kind   text CONSTRAINT security_alerts_ack_kind_ck CHECK (acknowledged_by_kind IN ('person', 'system', 'service')),
  acknowledged_by_ref    text CONSTRAINT security_alerts_ack_ref_ck CHECK (acknowledged_by_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$'),
  acknowledged_reason    text CONSTRAINT security_alerts_ack_reason_ck CHECK (acknowledged_reason IN (
    'under_investigation', 'reviewed_benign', 'reviewed_confirmed', 'mitigated', 'false_positive', 'accepted_risk', 'duplicate', 'test_event')),
  resolved_at            timestamptz,
  resolved_by_kind       text CONSTRAINT security_alerts_res_kind_ck CHECK (resolved_by_kind IN ('person', 'system', 'service')),
  resolved_by_ref        text CONSTRAINT security_alerts_res_ref_ck CHECK (resolved_by_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$'),
  resolved_reason        text CONSTRAINT security_alerts_res_reason_ck CHECK (resolved_reason IN (
    'under_investigation', 'reviewed_benign', 'reviewed_confirmed', 'mitigated', 'false_positive', 'accepted_risk', 'duplicate', 'test_event')),
  -- Varslingsbokhold (utboks-spor): kun kode og tall, aldri innhold, mottaker eller leverandoertekst.
  notified_at            timestamptz,
  notify_attempts        integer NOT NULL DEFAULT 0
    CONSTRAINT security_alerts_notify_attempts_ck CHECK (notify_attempts >= 0),
  notify_last_attempt_at timestamptz,
  notify_last_error      text
    CONSTRAINT security_alerts_notify_error_ck CHECK (notify_last_error IS NULL OR notify_last_error ~ '^[a-z][a-z0-9_]{1,60}$'),
  PRIMARY KEY (tenant_id, alert_id),
  CONSTRAINT security_alerts_window_ck CHECK (window_end >= window_start),
  -- Tilstand og stempler hoerer sammen (alt-eller-ingenting): open har ingen, acknowledged har ack-stempelet, resolved har begge. Aktoer OG aarsakskode kreves i hvert stempel.
  CONSTRAINT security_alerts_state_stamps_ck CHECK (
    (state = 'open'
      AND acknowledged_at IS NULL AND acknowledged_by_kind IS NULL AND acknowledged_by_ref IS NULL AND acknowledged_reason IS NULL
      AND resolved_at IS NULL AND resolved_by_kind IS NULL AND resolved_by_ref IS NULL AND resolved_reason IS NULL)
    OR (state = 'acknowledged'
      AND acknowledged_at IS NOT NULL AND acknowledged_by_kind IS NOT NULL AND acknowledged_by_ref IS NOT NULL AND acknowledged_reason IS NOT NULL
      AND resolved_at IS NULL AND resolved_by_kind IS NULL AND resolved_by_ref IS NULL AND resolved_reason IS NULL)
    OR (state = 'resolved'
      AND acknowledged_at IS NOT NULL AND acknowledged_by_kind IS NOT NULL AND acknowledged_by_ref IS NOT NULL AND acknowledged_reason IS NOT NULL
      AND resolved_at IS NOT NULL AND resolved_by_kind IS NOT NULL AND resolved_by_ref IS NOT NULL AND resolved_reason IS NOT NULL))
);
-- DEDUPE: ett ikke-loest varsel per (tenant, noekkel). Et LOEST varsel hindrer ikke et nytt (ny hendelse etter loesning er nytt bevis).
CREATE UNIQUE INDEX security_alerts_dedupe_uq ON security_alerts (tenant_id, dedupe_key) WHERE state <> 'resolved';
CREATE INDEX security_alerts_tenant_state_idx ON security_alerts (tenant_id, state, created_at DESC);
-- Utboksen: varsler som krever melding, ikke er levert og ikke er loest.
CREATE INDEX security_alerts_pending_idx ON security_alerts (tenant_id, notify_last_attempt_at NULLS FIRST) WHERE notify_required AND notified_at IS NULL AND state <> 'resolved';

-- Vakten: alle regler for hva som kan endres staar HER (ikke i appkoden), saa en kompromittert runtime-rolle med rett SQL ikke kan skjule, senke eller omskrive et varsel.
CREATE FUNCTION security_alerts_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  old_rank integer;
  new_rank integer;
BEGIN
  NEW.notify_required := NEW.minimum_response && ARRAY['notify_owner', 'notify_security_channel']::text[];
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' THEN
      RAISE EXCEPTION 'security_alerts_invalid_insert: et nytt varsel er alltid open' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.notified_at IS NOT NULL OR NEW.notify_attempts <> 0 OR NEW.notify_last_attempt_at IS NOT NULL OR NEW.notify_last_error IS NOT NULL THEN
      RAISE EXCEPTION 'security_alerts_invalid_insert: varslingsbokholdet starter tomt' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF OLD.state = 'resolved' THEN
    RAISE EXCEPTION 'security_alerts_resolved_immutable: et loest varsel kan ikke endres' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.alert_id IS DISTINCT FROM OLD.alert_id OR NEW.scope IS DISTINCT FROM OLD.scope OR NEW.rule_id IS DISTINCT FROM OLD.rule_id
     OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key OR NEW.first_event_id IS DISTINCT FROM OLD.first_event_id OR NEW.window_start IS DISTINCT FROM OLD.window_start
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'security_alerts_identity_immutable: tenant, id, scope, regel, noekkel, foerste hendelse, vindusstart og opprettelsestid er uforanderlige' USING ERRCODE = 'check_violation';
  END IF;
  -- Tilstandsmaskinen: open -> open | acknowledged; acknowledged -> acknowledged | resolved. Ingenting annet.
  IF NOT ((OLD.state = 'open' AND NEW.state IN ('open', 'acknowledged')) OR (OLD.state = 'acknowledged' AND NEW.state IN ('acknowledged', 'resolved'))) THEN
    RAISE EXCEPTION 'security_alerts_invalid_transition: % -> % er ikke en lovlig overgang', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  -- Stemplene er skrevet ETT gang, ved overgangen, og er deretter uforanderlige (acknowledged-stempelet kan ikke omskrives mens varselet er acknowledged eller senere).
  IF OLD.state <> 'open' AND (NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at OR NEW.acknowledged_by_kind IS DISTINCT FROM OLD.acknowledged_by_kind
     OR NEW.acknowledged_by_ref IS DISTINCT FROM OLD.acknowledged_by_ref OR NEW.acknowledged_reason IS DISTINCT FROM OLD.acknowledged_reason) THEN
    RAISE EXCEPTION 'security_alerts_stamp_immutable: anerkjennelsen kan ikke omskrives' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = OLD.state AND (NEW.resolved_at IS DISTINCT FROM OLD.resolved_at OR NEW.resolved_by_kind IS DISTINCT FROM OLD.resolved_by_kind
     OR NEW.resolved_by_ref IS DISTINCT FROM OLD.resolved_by_ref OR NEW.resolved_reason IS DISTINCT FROM OLD.resolved_reason) THEN
    RAISE EXCEPTION 'security_alerts_stamp_immutable: stempelet kan kun skrives ved overgangen' USING ERRCODE = 'check_violation';
  END IF;
  -- Alvor, antall, vindusslutt og intensjoner kan bare gaa OPP (ingen nedgradering utenom acknowledge/resolve).
  old_rank := CASE OLD.severity WHEN 'low' THEN 0 WHEN 'medium' THEN 1 WHEN 'high' THEN 2 ELSE 3 END;
  new_rank := CASE NEW.severity WHEN 'low' THEN 0 WHEN 'medium' THEN 1 WHEN 'high' THEN 2 ELSE 3 END;
  IF new_rank < old_rank THEN
    RAISE EXCEPTION 'security_alerts_downgrade: alvor kan ikke senkes' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.event_count < OLD.event_count THEN
    RAISE EXCEPTION 'security_alerts_downgrade: antall kan ikke senkes' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.window_end < OLD.window_end THEN
    RAISE EXCEPTION 'security_alerts_downgrade: vindusslutt kan ikke flyttes tilbake' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (NEW.minimum_response @> OLD.minimum_response) THEN
    RAISE EXCEPTION 'security_alerts_downgrade: intensjoner kan ikke fjernes' USING ERRCODE = 'check_violation';
  END IF;
  -- Varslingsbokholdet: levert-tidspunktet settes ett gang; forsoeksteller og siste forsoek kan bare gaa fremover.
  IF OLD.notified_at IS NOT NULL AND NEW.notified_at IS DISTINCT FROM OLD.notified_at THEN
    RAISE EXCEPTION 'security_alerts_notify_immutable: levert-tidspunktet kan ikke endres' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.notify_attempts < OLD.notify_attempts THEN
    RAISE EXCEPTION 'security_alerts_downgrade: forsoeksteller kan ikke senkes' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER security_alerts_guard_trg
  BEFORE INSERT OR UPDATE ON security_alerts
  FOR EACH ROW EXECUTE FUNCTION security_alerts_guard();

CREATE FUNCTION security_alerts_forbid_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: security_alerts tillater ikke %', TG_OP;
END;
$$;
CREATE TRIGGER security_alerts_no_delete
  BEFORE DELETE ON security_alerts
  FOR EACH ROW EXECUTE FUNCTION security_alerts_forbid_delete();
CREATE TRIGGER security_alerts_no_truncate
  BEFORE TRUNCATE ON security_alerts
  FOR EACH STATEMENT EXECUTE FUNCTION security_alerts_forbid_delete();

ALTER TABLE security_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY security_alerts_tenant ON security_alerts
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Lese, opprette og endre (kun det triggeren tillater). Ingen DELETE, aldri TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT, UPDATE ON security_alerts TO jarvis_app;
