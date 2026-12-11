-- WP-MC4b (HF3 MC-4 del b, DV6/LG7, D-MC-14, §4, §11.2, D-496/D-497): RECOVERY OG SUCCESSION. EXPAND-ONLY (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data). Flagget `JARVIS_MC_RECOVERY` (off/on) styrer hva KODEN gjør
-- med tabellene; databasevaktene under gjelder alltid. DORMANT: ingenting skriver disse tabellene før flagget er PÅ.
--
-- HVA: `recovery_requests` er en high-assurance recovery (tapt enhet, ny passnøkkel, kontogjenoppretting) eller en succession med en LUKKET tilstandsmaskin
--   requested -> notifying -> cooling_off -> awaiting_approval -> approved -> completed   (sidegrener: denied | cancelled | expired | blocked_notification; alle fem er terminale)
-- som databasen selv håndhever (triggeren `jarvis_recovery_requests_guard`: lovlige kanter, terminale rader uforanderlige, `cooling_off_until` settes av DATABASENS klokke ved overgangen notifying -> cooling_off og kan aldri kortes, nedkjølingen må være utløpt
-- før awaiting_approval, godkjenning krever ekte godkjenningsrader (to distinkte custodians for succession), fullføring krever en fullføringshandling og et ok-resultat, og varslingen må være levert FØR nedkjølingen starter: en feilet varsling er `blocked_notification`,
-- aldri stillhet). Én åpen recovery per (tenant, person) er en partiell unik indeks.
-- D-64: tilstandsmaskinen, nedkjølingen, godkjenningsreglene og kontaktene er JARVIS_CANONICAL. Varslingen går over de EKSISTERENDE MC-13a-transportene (SMS, Telegram) uten ny leverandør; selve IdP-passnøkkelen er EXTERNAL bak en port.
--
-- PERSONVERN (K6): ingen kontaktverdi (telefonnummer, chat-id) lagres i klartekst her. `recovery_contacts` har kun en PEKER (`secret_path` + `secret_key`, samme form som MC-5a) mot hemmelighetsleverandøren, og en formkontroll på hvert tekstfelt. Varsel-
-- radene har kun kanalkind, tidspunkt og en lukket utfallskode (aldri mottaker eller innhold).
--
-- Klassifisering (MC8a): alle tabellene er ORG_OWNED (tenant-eid, RLS FORCE med WITH CHECK). Tenant-LØS recovery (en person uten organisasjon) er en PLATFORM-sak (egen rolle, MC-9) og er DEFERRED: en recovery gjelder alltid en organisasjonskontekst.
-- Rettigheter (minste privilegium): runtime-rollen kan opprette og flytte en recovery gjennom de LOVLIGE kantene (INSERT/UPDATE), men har KUN SELECT på godkjenninger (`recovery_approvals`), succession-oppsettet, custodians og capabilities: de skrives av
-- admin-banen (ops-CLI, `ops/nas/recovery.sh`), så en kompromittert api/worker hverken kan forfalske en godkjenning, aktivere succession, opprette en custodian eller utstede en capability. Selve fullføringen (innrullingsbillett: `createEnrollmentTicket` krever admin) er også admin-banen.
-- Ingen SECURITY DEFINER; HVER ny triggerfunksjon har `SET search_path = pg_catalog, public, pg_temp` i sin EGEN definisjon (WP-SHADOW1).
--
-- Rollback: forover-only (migratoren har ingen ned-migrasjoner). Tabellene kan stå urørt: eldre kode ignorerer dem, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md.

-- jarvis-class: recovery_requests ORG_OWNED
CREATE TABLE recovery_requests (
  tenant_id            text        NOT NULL REFERENCES tenants (tenant_id),
  recovery_id          text        NOT NULL,
  -- Subjektet (personen recoveryen gjelder). Ingen FK mot `people`: raden er sporingsbevis og skal ikke blokkere en senere sletting av personen (samme holdning som `device_trust_events`).
  person_id            text        NOT NULL,
  kind                 text        NOT NULL,
  state                text        NOT NULL DEFAULT 'requested',
  initiated_via        text        NOT NULL,
  -- SHA-256 (hex) av kildesesjon eller kilde-IP + tenant: nøkkelen til rategrensen per kilde. ALDRI en rå IP eller en sesjons-id.
  source_ref           text,
  requested_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Varigheten som ble valgt (gulv: 1 time, succession 24 timer) og tidspunktet nedkjølingen slutter (satt av DATABASENS klokke ved overgangen notifying -> cooling_off; aldri av appen).
  cooling_off_s        integer     NOT NULL,
  cooling_off_until    timestamptz,
  expires_at           timestamptz NOT NULL,
  -- SHA-256 (hex) av engangs-tokenet subjektet kan avbryte med (aldri tokenet selv).
  cancel_token_hash    text,
  cancel_token_used_at timestamptz,
  -- Fiks-runde 1 (A-HIGH-1/B-H1): en UAUTENTISERT start (`unauthenticated_web`) nedgraderer ALDRI en enhet ved start; den varsler subjektets uavhengige kontakt med en avbryt-kode OG en bekreftelseskode (kun hashen lagres). Først når innehaveren bekrefter
  -- (`contact_confirmed_at`, satt av databasens klokke i samme transaksjon som nedgraderingen) kan forløpet gå videre til `awaiting_approval`; uten bekreftelse innen `confirm_deadline` utløper det uten å ha rørt noe. Operatør-, succession- og autentiserte starter har ingen av disse.
  confirm_token_hash   text,
  contact_confirmed_at timestamptz,
  confirm_deadline     timestamptz,
  verification_steps   text[]      NOT NULL DEFAULT '{}',
  completion_action    text,
  completion_result    text,
  succession_trigger   text,
  proof_kind           text,
  proof_ref            text,
  correlation          text        NOT NULL,
  last_reason_code     text,
  PRIMARY KEY (tenant_id, recovery_id),
  CONSTRAINT recovery_requests_id_ck CHECK (recovery_id ~ '^rec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT recovery_requests_person_ck CHECK (char_length(person_id) BETWEEN 1 AND 256),
  CONSTRAINT recovery_requests_kind_ck CHECK (kind IN ('lost_device', 'new_passkey', 'account_recovery', 'succession')),
  CONSTRAINT recovery_requests_state_ck CHECK (state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved', 'completed', 'denied', 'cancelled', 'expired', 'blocked_notification')),
  CONSTRAINT recovery_requests_via_ck CHECK (initiated_via IN ('authenticated_session', 'unauthenticated_web', 'operator_cli')),
  CONSTRAINT recovery_requests_source_ck CHECK (source_ref IS NULL OR source_ref ~ '^[0-9a-f]{64}$'),
  -- Gulvet er strukturelt: en vanlig recovery har minst 1 time, en succession minst 24 timer; aldri over 30 døgn. Appen kan velge lengre, aldri kortere.
  CONSTRAINT recovery_requests_cooling_ck CHECK (cooling_off_s <= 2592000 AND ((kind = 'succession' AND cooling_off_s >= 86400) OR (kind <> 'succession' AND cooling_off_s >= 3600))),
  CONSTRAINT recovery_requests_expiry_ck CHECK (expires_at > requested_at AND expires_at <= requested_at + interval '60 days'),
  CONSTRAINT recovery_requests_cooling_until_ck CHECK (cooling_off_until IS NULL OR cooling_off_until >= requested_at + make_interval(secs => cooling_off_s) - interval '1 second'),
  CONSTRAINT recovery_requests_token_ck CHECK (cancel_token_hash IS NULL OR cancel_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT recovery_requests_steps_ck CHECK (verification_steps <@ ARRAY['subject_contact_notified', 'org_owner_notified', 'platform_notified', 'contact_confirmed', 'cooling_off_elapsed', 'approval_recorded', 'custodian_quorum', 'identity_proof_recorded', 'completion_executed']::text[]),
  CONSTRAINT recovery_requests_completion_action_ck CHECK (completion_action IS NULL OR completion_action IN ('issue_enrollment_ticket', 'reset_passkey', 'issue_ticket_and_reset_passkey', 'grant_succession_capabilities')),
  CONSTRAINT recovery_requests_completion_result_ck CHECK (completion_result IS NULL OR completion_result IN ('ok', 'ticket_failed', 'idp_unavailable', 'idp_failed', 'membership_changed')),
  -- Succession (K7): en dokumentert trigger og et rolle-/identitetsbevis fra LUKKEDE lister er påkrevd, og kun succession har dem.
  CONSTRAINT recovery_requests_trigger_ck CHECK (succession_trigger IS NULL OR succession_trigger IN ('owner_deceased', 'owner_incapacitated', 'owner_unreachable', 'legal_ownership_transfer', 'continuity_drill')),
  CONSTRAINT recovery_requests_proof_kind_ck CHECK (proof_kind IS NULL OR proof_kind IN ('custodian_attestation', 'legal_document_reference', 'independent_contact_confirmation')),
  CONSTRAINT recovery_requests_proof_ref_ck CHECK (proof_ref IS NULL OR (proof_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$' AND proof_ref !~ '[A-Za-z0-9]{25,}')),
  CONSTRAINT recovery_requests_succession_ck CHECK ((kind = 'succession') = (succession_trigger IS NOT NULL AND proof_kind IS NOT NULL AND proof_ref IS NOT NULL) AND (kind = 'succession' OR (succession_trigger IS NULL AND proof_kind IS NULL AND proof_ref IS NULL))),
  CONSTRAINT recovery_requests_correlation_ck CHECK (correlation ~ '^[A-Za-z0-9_.:-]{8,64}$'),
  CONSTRAINT recovery_requests_reason_ck CHECK (last_reason_code IS NULL OR last_reason_code IN (
    'requested', 'notifications_queued', 'notifications_delivered', 'notification_failed', 'no_recipient', 'contact_confirmed', 'cooling_off_elapsed', 'approved', 'completed', 'cancelled_by_subject', 'cancelled_by_token', 'cancelled_by_owner',
    'superseded_by_authenticated', 'denied_by_owner', 'denied_by_policy', 'expired', 'unconfirmed_expired', 'membership_changed', 'stale_request')),
  CONSTRAINT recovery_requests_cancel_used_ck CHECK (cancel_token_used_at IS NULL OR (cancel_token_hash IS NOT NULL AND state = 'cancelled')),
  -- Bekreftelsen finnes KUN for en uautentisert start: fristen er påkrevd for den (høyst 7 døgn, aldri etter levetiden), hashen er et SHA-256, og bare en uautentisert rad kan være bekreftet.
  CONSTRAINT recovery_requests_confirm_token_ck CHECK (confirm_token_hash IS NULL OR (confirm_token_hash ~ '^[0-9a-f]{64}$' AND initiated_via = 'unauthenticated_web')),
  CONSTRAINT recovery_requests_confirm_deadline_ck CHECK ((initiated_via = 'unauthenticated_web') = (confirm_deadline IS NOT NULL)
    AND (confirm_deadline IS NULL OR (confirm_deadline > requested_at AND confirm_deadline <= requested_at + interval '7 days' AND confirm_deadline <= expires_at))),
  CONSTRAINT recovery_requests_confirmed_ck CHECK (contact_confirmed_at IS NULL OR (initiated_via = 'unauthenticated_web' AND confirm_token_hash IS NOT NULL))
);
-- Én åpen recovery per (tenant, person): å åpne en ny mens en er åpen er en unik-brudd (23505), ikke en stille duplikat.
CREATE UNIQUE INDEX recovery_requests_one_open_idx ON recovery_requests (tenant_id, person_id) WHERE state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved');
CREATE INDEX recovery_requests_person_idx ON recovery_requests (tenant_id, person_id, requested_at DESC);
CREATE INDEX recovery_requests_source_idx ON recovery_requests (tenant_id, source_ref, requested_at) WHERE source_ref IS NOT NULL;
CREATE INDEX recovery_requests_open_idx ON recovery_requests (tenant_id, state, expires_at) WHERE state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved');

ALTER TABLE recovery_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY recovery_requests_tenant ON recovery_requests
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON recovery_requests TO jarvis_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON recovery_requests FROM jarvis_app;

-- jarvis-class: recovery_notifications ORG_OWNED
CREATE TABLE recovery_notifications (
  tenant_id    text        NOT NULL,
  recovery_id  text        NOT NULL,
  seq          integer     NOT NULL,
  target_role  text        NOT NULL,
  -- Referansen til kontakten (`recovery_contacts.contact_id`) for en subjektkontakt; NULL for plattformmottakeren og en org-eier uten registrert kontakt-id. ALDRI en verdi.
  contact_ref  text,
  channel_kind text        NOT NULL,
  purpose      text        NOT NULL,
  state        text        NOT NULL DEFAULT 'queued',
  -- En lukket utfallskode (leveringsfeil fra MC-13a-vokabularet pluss kontaktkoder); aldri leverandørtekst, mottaker eller innhold.
  outcome_code text,
  queued_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  sent_at      timestamptz,
  PRIMARY KEY (tenant_id, recovery_id, seq),
  FOREIGN KEY (tenant_id, recovery_id) REFERENCES recovery_requests (tenant_id, recovery_id),
  CONSTRAINT recovery_notifications_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (tenant_id),
  CONSTRAINT recovery_notifications_role_ck CHECK (target_role IN ('subject', 'org_owner', 'platform')),
  CONSTRAINT recovery_notifications_kind_ck CHECK (channel_kind IN ('sms', 'telegram')),
  CONSTRAINT recovery_notifications_purpose_ck CHECK (purpose IN ('requested', 'confirmed', 'cancelled', 'approved', 'completed', 'succession_requested')),
  CONSTRAINT recovery_notifications_state_ck CHECK (state IN ('queued', 'sent', 'failed')),
  CONSTRAINT recovery_notifications_contact_ck CHECK (contact_ref IS NULL OR (contact_ref ~ '^rcn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')),
  CONSTRAINT recovery_notifications_code_ck CHECK (outcome_code IS NULL OR outcome_code ~ '^[a-z][a-z0-9_]{1,60}$'),
  CONSTRAINT recovery_notifications_sent_ck CHECK ((state = 'sent') = (sent_at IS NOT NULL)),
  CONSTRAINT recovery_notifications_seq_ck CHECK (seq BETWEEN 1 AND 64)
);

ALTER TABLE recovery_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY recovery_notifications_tenant ON recovery_notifications
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON recovery_notifications TO jarvis_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON recovery_notifications FROM jarvis_app;

-- jarvis-class: recovery_attempts ORG_OWNED
-- Fiks-runde 1 (A-HIGH-1/B-H1, B-M1, A-L6): TELLER-LAGERET for forsøk på å starte en recovery (en rad per forsøk, ALLE utfall: også `already_open`, rategrense, ukjent subjekt og ingen kontakt). Det er IKKE bevis (revisjonen er sporet): det er en avgrenset, rydbar tellebasis for rategrensene, så en
-- restart aldri nullstiller dem. Ingen rå IP, sesjons-id eller person-id: `source_ref` og `subject_ref` er HMAC-er (serverhemmelighet) og aldri reverserbare fra databasen alene. Raden holdes avgrenset av to ting: tjenesten lagrer ikke flere enn `record_cap` rader per tenant og klasse i vinduet (når taket er nådd er
-- grensen uansett nådd), og `tick()` sletter rader eldre enn 25 timer. Operatør- og succession-starter lagres ikke (de er unntatt grensene). Ingen UPDATE: en rad er et teller-tikk.
CREATE TABLE recovery_attempts (
  tenant_id   text        NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  attempt_id  text        NOT NULL,
  at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  via         text        NOT NULL,
  subject_ref text,
  source_ref  text,
  outcome     text        NOT NULL,
  PRIMARY KEY (tenant_id, attempt_id),
  CONSTRAINT recovery_attempts_id_ck CHECK (attempt_id ~ '^att-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT recovery_attempts_via_ck CHECK (via IN ('unauthenticated_web', 'authenticated_session')),
  CONSTRAINT recovery_attempts_subject_ck CHECK (subject_ref IS NULL OR subject_ref ~ '^[0-9a-f]{64}$'),
  CONSTRAINT recovery_attempts_source_ck CHECK (source_ref IS NULL OR source_ref ~ '^[0-9a-f]{64}$'),
  CONSTRAINT recovery_attempts_outcome_ck CHECK (outcome IN ('started', 'already_open', 'rate_limited', 'no_contact', 'membership_unusable', 'signal_failed'))
);
CREATE INDEX recovery_attempts_tenant_idx ON recovery_attempts (tenant_id, via, at);
CREATE INDEX recovery_attempts_subject_idx ON recovery_attempts (tenant_id, via, subject_ref, at) WHERE subject_ref IS NOT NULL;
CREATE INDEX recovery_attempts_source_idx ON recovery_attempts (tenant_id, via, source_ref, at) WHERE source_ref IS NOT NULL;

ALTER TABLE recovery_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY recovery_attempts_tenant ON recovery_attempts
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime kan telle (INSERT) og rydde (DELETE) sine egne rader; aldri endre en (UPDATE) eller tømme tabellen.
GRANT SELECT, INSERT, DELETE ON recovery_attempts TO jarvis_app;
REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON recovery_attempts FROM jarvis_app;

-- jarvis-class: recovery_approvals ORG_OWNED
CREATE TABLE recovery_approvals (
  tenant_id               text        NOT NULL REFERENCES tenants (tenant_id),
  recovery_id             text        NOT NULL,
  approval_id             text        NOT NULL,
  approver_kind           text        NOT NULL,
  -- `person:<id>` (org-eier/custodian med signert godkjenning) eller `system:operator_cli` (plattformeierens NAS-handling).
  approver_ref            text        NOT NULL,
  -- Nøkkelavtrykket (SHA-256 hex) av enheten som signerte (aldri nøkkelen): to godkjenninger kan aldri komme fra SAMME nøkkel. NULL for operatør-CLI.
  approver_key_fingerprint text,
  approving_device_id     text,
  decision                text        NOT NULL,
  decided_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- SHA-256 (hex) av den signerte godkjenningen (sporbarhet; aldri signaturen eller nyttelasten).
  evidence_digest         text,
  PRIMARY KEY (tenant_id, recovery_id, approval_id),
  FOREIGN KEY (tenant_id, recovery_id) REFERENCES recovery_requests (tenant_id, recovery_id),
  -- Én godkjenning per person og per nøkkel: distinkte personer OG distinkte enheter (K7).
  CONSTRAINT recovery_approvals_person_uq UNIQUE (tenant_id, recovery_id, approver_ref),
  CONSTRAINT recovery_approvals_key_uq UNIQUE (tenant_id, recovery_id, approver_key_fingerprint),
  CONSTRAINT recovery_approvals_id_ck CHECK (approval_id ~ '^apr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT recovery_approvals_kind_ck CHECK (approver_kind IN ('org_owner', 'custodian', 'operator')),
  CONSTRAINT recovery_approvals_ref_ck CHECK (approver_ref ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:operator_cli)$'),
  CONSTRAINT recovery_approvals_operator_ck CHECK ((approver_kind = 'operator') = (approver_ref = 'system:operator_cli')),
  CONSTRAINT recovery_approvals_fp_ck CHECK (approver_key_fingerprint IS NULL OR approver_key_fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT recovery_approvals_key_required_ck CHECK ((approver_kind = 'operator') = (approver_key_fingerprint IS NULL)),
  CONSTRAINT recovery_approvals_decision_ck CHECK (decision IN ('approve', 'deny')),
  CONSTRAINT recovery_approvals_digest_ck CHECK (evidence_digest IS NULL OR evidence_digest ~ '^[0-9a-f]{64}$')
);

ALTER TABLE recovery_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY recovery_approvals_tenant ON recovery_approvals
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime kan KUN lese godkjenninger: de skrives av admin-banen etter signaturverifisering (ops-CLI).
GRANT SELECT ON recovery_approvals TO jarvis_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON recovery_approvals FROM jarvis_app;

-- Fiks-runde 1 (B-L1, A-L7): nøkkelnavnet til en kontaktpeker er AVLEDET av (tenant, person) og en plass 0 til 9: `RECOVERY_CONTACT_` + de 16 første store hex-tegnene av SHA-256 over `tenant || chr(31) || person` (plass 0) eller
-- `tenant || chr(31) || person || chr(31) || plass` (plass 1 til 9; én egen hemmelighet per SAMTIDIG kontakt, så den gamle kontakten under et bytte beholder sin verdi og kan varsles). To tenanter eller personer kan aldri dele et navn, og en peker
-- kan aldri lese en annen persons hemmelighet. Samme avledning som `recoveryContactSecretKey` i kontraktene (en test låser paritet). IMMUTABLE: brukes i en CHECK.
-- Fiks-runde 2 (B-INFO a): avledningen er injektiv kun når hverken tenant eller person inneholder skilletegnet (chr(31)); ellers ville (tenant, 'A', plass 1) og (tenant, 'A' || chr(31) || '1', plass 0) fått samme navn. En id med skilletegnet eier ingen nøkkel (samme regel som `recoveryContactIdentityValid`).
CREATE FUNCTION jarvis_recovery_contact_key_ok(p_tenant text, p_person text, p_key text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT position(chr(31) in p_tenant) = 0 AND position(chr(31) in p_person) = 0 AND p_key = ANY (ARRAY(
    SELECT 'RECOVERY_CONTACT_' || upper(substr(encode(sha256(convert_to(p_tenant || chr(31) || p_person || CASE WHEN s = 0 THEN '' ELSE chr(31) || s::text END, 'UTF8')), 'hex'), 1, 16))
      FROM generate_series(0, 9) AS s))
$$;

-- jarvis-class: recovery_contacts ORG_OWNED
CREATE TABLE recovery_contacts (
  tenant_id            text        NOT NULL REFERENCES tenants (tenant_id),
  contact_id           text        NOT NULL,
  person_id            text        NOT NULL,
  channel_kind         text        NOT NULL,
  -- PEKEREN mot hemmelighetsleverandøren (samme form som MC-5a: sti + nøkkelnavn). ALDRI telefonnummeret eller chat-id-en.
  secret_path          text        NOT NULL,
  secret_key           text        NOT NULL,
  state                text        NOT NULL DEFAULT 'pending_test',
  -- Test-send med bekreftelse: SHA-256 (hex) av koden som ble sendt til kontakten; kontakten er ikke brukbar før koden er bekreftet.
  test_code_hash       text,
  test_sent_at         timestamptz,
  test_confirmed_at    timestamptz,
  -- Å ENDRE en kontakt er en høyrisikohandling: den nye kontakten blir først aktiv når nedkjølingen er utløpt (databasens klokke), testen er bekreftet OG den GAMLE kontakten har FÅTT varselet (`old_contact_notified_at`, satt av databasens klokke etter en
  -- vellykket levering; tick() sender varselet på nytt til det er levert); den gamle kontakten kan avbryte (engangs-token, kun hash; byttes kun mens varselet ikke er levert).
  activate_after       timestamptz,
  supersedes_contact_id text,
  change_token_hash    text,
  old_contact_notified_at timestamptz,
  -- Fiks-runde 1 (A-L1): når en kontakt ble aktiv og når den ble fjernet (databasens klokke, uforanderlige): en kontakt som er fjernet siste 24 timer gjør en ny registrering til et BYTTE (aldri en omvei rundt nedkjølingen og varselet).
  activated_at         timestamptz,
  removed_at           timestamptz,
  -- Fiks-runde 1 (A-L8): forsøksgrenser for testkoden (DB-bakte tak, vinduene regnes på databasens klokke): høyst 3 utsendelser og 5 gale koder per time per kontakt; 10 gale koder totalt gjør kontakten terminal (`removed`).
  test_bad_codes       integer     NOT NULL DEFAULT 0,
  test_bad_window_start timestamptz,
  test_bad_in_window   integer     NOT NULL DEFAULT 0,
  test_send_window_start timestamptz,
  test_sends_in_window integer     NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by           text        NOT NULL,
  updated_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, contact_id),
  CONSTRAINT recovery_contacts_id_ck CHECK (contact_id ~ '^rcn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT recovery_contacts_person_ck CHECK (char_length(person_id) BETWEEN 1 AND 256),
  CONSTRAINT recovery_contacts_kind_ck CHECK (channel_kind IN ('sms', 'telegram')),
  CONSTRAINT recovery_contacts_path_ck CHECK (secret_path ~ '^/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}(/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63})*)?$' AND length(secret_path) <= 200 AND secret_path !~ '[A-Za-z0-9]{25,}'),
  CONSTRAINT recovery_contacts_key_ck CHECK (jarvis_recovery_contact_key_ok(tenant_id, person_id, secret_key)),
  CONSTRAINT recovery_contacts_state_ck CHECK (state IN ('pending_test', 'pending_change', 'active', 'superseded', 'removed')),
  CONSTRAINT recovery_contacts_code_ck CHECK (test_code_hash IS NULL OR test_code_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT recovery_contacts_token_ck CHECK (change_token_hash IS NULL OR change_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT recovery_contacts_supersedes_ck CHECK (supersedes_contact_id IS NULL OR supersedes_contact_id ~ '^rcn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT recovery_contacts_created_by_ck CHECK (created_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT recovery_contacts_change_ck CHECK ((state = 'pending_change') = (activate_after IS NOT NULL AND supersedes_contact_id IS NOT NULL AND change_token_hash IS NOT NULL) OR state IN ('active', 'superseded', 'removed')),
  CONSTRAINT recovery_contacts_active_tested_ck CHECK (state <> 'active' OR test_confirmed_at IS NOT NULL),
  -- Varselet til den gamle kontakten finnes kun for en rad som avløser en annen; aktivitets- og fjerningstidspunktene følger tilstanden.
  CONSTRAINT recovery_contacts_notified_ck CHECK (old_contact_notified_at IS NULL OR supersedes_contact_id IS NOT NULL),
  CONSTRAINT recovery_contacts_activated_ck CHECK ((state IN ('active', 'superseded') AND activated_at IS NOT NULL) OR (state IN ('pending_test', 'pending_change') AND activated_at IS NULL) OR state = 'removed'),
  CONSTRAINT recovery_contacts_removed_ck CHECK ((removed_at IS NOT NULL) = (state = 'removed')),
  CONSTRAINT recovery_contacts_attempts_ck CHECK (test_bad_codes BETWEEN 0 AND 10 AND test_bad_in_window BETWEEN 0 AND 5 AND test_sends_in_window BETWEEN 0 AND 3 AND (test_bad_codes < 10 OR state = 'removed'))
);
-- Høyst én aktiv kontakt per (tenant, person): en erstatning avløser den gamle i samme transaksjon.
CREATE UNIQUE INDEX recovery_contacts_one_active_idx ON recovery_contacts (tenant_id, person_id) WHERE state = 'active';
CREATE UNIQUE INDEX recovery_contacts_one_pending_idx ON recovery_contacts (tenant_id, person_id) WHERE state IN ('pending_test', 'pending_change');
CREATE INDEX recovery_contacts_person_idx ON recovery_contacts (tenant_id, person_id, state);

ALTER TABLE recovery_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_contacts FORCE ROW LEVEL SECURITY;
CREATE POLICY recovery_contacts_tenant ON recovery_contacts
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON recovery_contacts TO jarvis_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON recovery_contacts FROM jarvis_app;

-- jarvis-class: succession_tenants ORG_OWNED
CREATE TABLE succession_tenants (
  tenant_id  text        PRIMARY KEY REFERENCES tenants (tenant_id),
  enabled    boolean     NOT NULL DEFAULT false,
  enabled_at timestamptz,
  enabled_by text        NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT succession_tenants_by_ck CHECK (enabled_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT succession_tenants_at_ck CHECK (enabled = (enabled_at IS NOT NULL))
);
ALTER TABLE succession_tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE succession_tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY succession_tenants_tenant ON succession_tenants
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Per-tenant aktivering av succession er en eier-handling på admin-banen; runtime kan kun lese.
GRANT SELECT ON succession_tenants TO jarvis_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON succession_tenants FROM jarvis_app;

-- jarvis-class: succession_custodians ORG_OWNED
CREATE TABLE succession_custodians (
  tenant_id  text        NOT NULL REFERENCES tenants (tenant_id),
  person_id  text        NOT NULL,
  status     text        NOT NULL DEFAULT 'active',
  added_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  added_by   text        NOT NULL,
  removed_at timestamptz,
  PRIMARY KEY (tenant_id, person_id),
  CONSTRAINT succession_custodians_person_ck CHECK (char_length(person_id) BETWEEN 1 AND 256),
  CONSTRAINT succession_custodians_status_ck CHECK (status IN ('active', 'removed') AND ((status = 'removed') = (removed_at IS NOT NULL))),
  CONSTRAINT succession_custodians_by_ck CHECK (added_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$')
);
ALTER TABLE succession_custodians ENABLE ROW LEVEL SECURITY;
ALTER TABLE succession_custodians FORCE ROW LEVEL SECURITY;
CREATE POLICY succession_custodians_tenant ON succession_custodians
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
GRANT SELECT ON succession_custodians TO jarvis_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON succession_custodians FROM jarvis_app;

-- jarvis-class: succession_capabilities ORG_OWNED
CREATE TABLE succession_capabilities (
  tenant_id             text        NOT NULL REFERENCES tenants (tenant_id),
  recovery_id           text        NOT NULL,
  person_id             text        NOT NULL,
  -- Navnet kommer fra en liten, lukket liste i kontrakten (`SUCCESSION_CAPABILITIES`): en nødarv gir midlertidige, avgrensede rettigheter i denne ene tenanten, aldri en varig eierrolle og aldri noe på tvers av tenanter.
  capability            text        NOT NULL,
  granted_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  capability_expires_at timestamptz NOT NULL,
  revoked_at            timestamptz,
  PRIMARY KEY (tenant_id, recovery_id, person_id, capability),
  FOREIGN KEY (tenant_id, recovery_id) REFERENCES recovery_requests (tenant_id, recovery_id),
  CONSTRAINT succession_capabilities_cap_ck CHECK (capability IN ('tenant_data_export', 'backup_verify', 'backup_restore', 'credential_rotation', 'audit_read', 'device_enrollment')),
  -- Aldri varig: utløpet er strengt etter tildelingen og høyst 30 døgn frem.
  CONSTRAINT succession_capabilities_expiry_ck CHECK (capability_expires_at > granted_at AND capability_expires_at <= granted_at + interval '30 days'),
  CONSTRAINT succession_capabilities_person_ck CHECK (char_length(person_id) BETWEEN 1 AND 256)
);
ALTER TABLE succession_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE succession_capabilities FORCE ROW LEVEL SECURITY;
CREATE POLICY succession_capabilities_tenant ON succession_capabilities
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
GRANT SELECT ON succession_capabilities TO jarvis_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON succession_capabilities FROM jarvis_app;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- Vakter
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Tilstandsmaskinen (K5): lovlige kanter, terminale rader uforanderlige, nedkjøling fra databasens klokke, godkjenning og fullføring krever bevis. Gjelder ALLE roller (også admin): det er maskinen, ikke et rettighetsspørsmål.
CREATE FUNCTION jarvis_recovery_requests_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  edge_ok   boolean;
  needed    integer;
  approved  integer;
  denied    integer;
  undelivered integer;
  platform_sent integer;
  subject_sent integer;
  owner_sent integer;
  wrong_kind integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state IS DISTINCT FROM 'requested' OR NEW.cooling_off_until IS NOT NULL OR NEW.cancel_token_hash IS NOT NULL OR NEW.cancel_token_used_at IS NOT NULL
       OR NEW.confirm_token_hash IS NOT NULL OR NEW.contact_confirmed_at IS NOT NULL
       OR NEW.completion_action IS NOT NULL OR NEW.completion_result IS NOT NULL OR cardinality(NEW.verification_steps) <> 0 THEN
      RAISE EXCEPTION 'recovery_insert_state_invalid' USING ERRCODE = '23514';
    END IF;
    NEW.requested_at := clock_timestamp();
    NEW.updated_at := NEW.requested_at;
    RETURN NEW;
  END IF;

  IF OLD.state NOT IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved') THEN
    RAISE EXCEPTION 'recovery_terminal_state_immutable: %', OLD.state USING ERRCODE = '23514';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.recovery_id IS DISTINCT FROM OLD.recovery_id OR NEW.person_id IS DISTINCT FROM OLD.person_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.initiated_via IS DISTINCT FROM OLD.initiated_via OR NEW.source_ref IS DISTINCT FROM OLD.source_ref OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
     OR NEW.cooling_off_s IS DISTINCT FROM OLD.cooling_off_s OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.confirm_deadline IS DISTINCT FROM OLD.confirm_deadline OR NEW.correlation IS DISTINCT FROM OLD.correlation
     OR NEW.succession_trigger IS DISTINCT FROM OLD.succession_trigger OR NEW.proof_kind IS DISTINCT FROM OLD.proof_kind OR NEW.proof_ref IS DISTINCT FROM OLD.proof_ref THEN
    RAISE EXCEPTION 'recovery_identity_immutable' USING ERRCODE = '23514';
  END IF;
  -- Fremdriftssporet kan kun vokse (aldri fjerne et steg).
  IF NOT (NEW.verification_steps @> OLD.verification_steps) THEN
    RAISE EXCEPTION 'recovery_steps_shrink' USING ERRCODE = '23514';
  END IF;
  -- Engangs-tokenene (avbryt og bekreft) settes kun ved requested -> notifying og kan aldri byttes eller fjernes.
  IF NEW.cancel_token_hash IS DISTINCT FROM OLD.cancel_token_hash AND NOT (OLD.cancel_token_hash IS NULL AND OLD.state = 'requested' AND NEW.state = 'notifying') THEN
    RAISE EXCEPTION 'recovery_token_immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.confirm_token_hash IS DISTINCT FROM OLD.confirm_token_hash AND NOT (OLD.confirm_token_hash IS NULL AND OLD.state = 'requested' AND NEW.state = 'notifying') THEN
    RAISE EXCEPTION 'recovery_confirm_token_immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.cancel_token_used_at IS NOT NULL AND NEW.cancel_token_used_at IS DISTINCT FROM OLD.cancel_token_used_at THEN
    RAISE EXCEPTION 'recovery_token_used_immutable' USING ERRCODE = '23514';
  END IF;
  -- Kontaktinnehaverens bekreftelse: kan settes ÉN gang, kun for en uautentisert start som har en bekreftelseskode, mens forløpet er varslet (`notifying`) eller nedkjøles (`cooling_off`) og FØR fristen; tidspunktet er databasens og kan aldri endres eller fjernes.
  IF NEW.contact_confirmed_at IS DISTINCT FROM OLD.contact_confirmed_at THEN
    IF OLD.contact_confirmed_at IS NOT NULL OR NEW.contact_confirmed_at IS NULL OR OLD.initiated_via <> 'unauthenticated_web' OR OLD.confirm_token_hash IS NULL
       OR OLD.state NOT IN ('notifying', 'cooling_off') OR clock_timestamp() >= OLD.confirm_deadline THEN
      RAISE EXCEPTION 'recovery_confirm_invalid' USING ERRCODE = '23514';
    END IF;
    NEW.contact_confirmed_at := clock_timestamp();
  END IF;

  IF NEW.state = OLD.state THEN
    IF NEW.cooling_off_until IS DISTINCT FROM OLD.cooling_off_until OR NEW.completion_action IS DISTINCT FROM OLD.completion_action OR NEW.completion_result IS DISTINCT FROM OLD.completion_result
       OR NEW.cancel_token_used_at IS DISTINCT FROM OLD.cancel_token_used_at THEN
      RAISE EXCEPTION 'recovery_same_state_change_invalid' USING ERRCODE = '23514';
    END IF;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
  END IF;

  edge_ok := CASE OLD.state
    WHEN 'requested' THEN NEW.state IN ('notifying', 'cancelled', 'denied', 'expired')
    WHEN 'notifying' THEN NEW.state IN ('cooling_off', 'blocked_notification', 'cancelled', 'denied', 'expired')
    WHEN 'cooling_off' THEN NEW.state IN ('awaiting_approval', 'cancelled', 'denied', 'expired')
    WHEN 'awaiting_approval' THEN NEW.state IN ('approved', 'cancelled', 'denied', 'expired')
    WHEN 'approved' THEN NEW.state IN ('completed', 'cancelled', 'denied', 'expired')
    ELSE false
  END;
  IF NOT edge_ok THEN
    RAISE EXCEPTION 'recovery_illegal_transition: % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
  END IF;

  -- En utløpt forespørsel kan kun merkes utløpt når utløpet faktisk er passert (databasens klokke), ELLER (en uautentisert start som aldri ble bekreftet) når bekreftelsesfristen er passert: da har ingen enhet vært rørt.
  IF NEW.state = 'expired' AND clock_timestamp() < OLD.expires_at
     AND NOT (OLD.initiated_via = 'unauthenticated_web' AND OLD.contact_confirmed_at IS NULL AND NEW.contact_confirmed_at IS NULL AND clock_timestamp() >= OLD.confirm_deadline) THEN
    RAISE EXCEPTION 'recovery_expiry_not_reached' USING ERRCODE = '23514';
  END IF;
  -- Fiks-runde 2 (B-L1): en forespørsel hvis levetid er passert (databasens klokke) kan verken godkjennes eller fullføres: den kan kun utløpe, avbrytes eller avslås. Ellers kunne en `approved` rad som sveipet ikke har feid ennå fullføres (billett) eller en utløpt `awaiting_approval` godkjennes.
  IF NEW.state IN ('approved', 'completed') AND clock_timestamp() >= OLD.expires_at THEN
    RAISE EXCEPTION 'recovery_expired_cannot_advance' USING ERRCODE = '23514';
  END IF;
  -- Varslingen MÅ være levert før nedkjølingen starter (aldri stille): ingen rad kan stå igjen som ikke-levert (unntatt subjektets rad for en succession: et dødt nummer skal ikke gjøre en nødarv umulig), plattformraden MÅ være levert,
  -- en uautentisert start krever at subjektets rad er levert (den bærer kodene), og en succession krever minst én levert eier-varsling i tillegg til plattformen (en annen eiers rad eller subjektets: subjektet er selv en eier).
  IF NEW.state = 'cooling_off' THEN
    SELECT count(*) FILTER (WHERE n.state <> 'sent' AND NOT (OLD.kind = 'succession' AND n.target_role = 'subject')), count(*) FILTER (WHERE n.state = 'sent' AND n.target_role = 'platform'),
           count(*) FILTER (WHERE n.state = 'sent' AND n.target_role = 'subject'), count(*) FILTER (WHERE n.state = 'sent' AND n.target_role = 'org_owner')
      INTO undelivered, platform_sent, subject_sent, owner_sent
      FROM recovery_notifications n WHERE n.tenant_id = OLD.tenant_id AND n.recovery_id = OLD.recovery_id AND n.purpose IN ('requested', 'succession_requested');
    IF undelivered <> 0 OR platform_sent = 0 OR (OLD.initiated_via = 'unauthenticated_web' AND subject_sent = 0) OR (OLD.kind = 'succession' AND owner_sent + subject_sent = 0) THEN
      RAISE EXCEPTION 'recovery_notifications_not_delivered' USING ERRCODE = '23514';
    END IF;
    -- Nedkjølingen starter NÅ og slutter etter den valgte varigheten på databasens klokke; appen kan aldri velge sluttidspunktet.
    NEW.cooling_off_until := clock_timestamp() + make_interval(secs => OLD.cooling_off_s);
  ELSIF NEW.cooling_off_until IS DISTINCT FROM OLD.cooling_off_until THEN
    RAISE EXCEPTION 'recovery_cooling_off_immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'awaiting_approval' AND (OLD.cooling_off_until IS NULL OR OLD.cooling_off_until > clock_timestamp()) THEN
    RAISE EXCEPTION 'recovery_cooling_off_not_elapsed' USING ERRCODE = '23514';
  END IF;
  -- En UAUTENTISERT start kan ikke gå til godkjenning før kontaktinnehaveren har bekreftet (en angriper som kjenner (tenant, person) kan aldri få forløpet videre uten kontakten).
  IF NEW.state = 'awaiting_approval' AND OLD.initiated_via = 'unauthenticated_web' AND NEW.contact_confirmed_at IS NULL THEN
    RAISE EXCEPTION 'recovery_contact_not_confirmed' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'approved' THEN
    needed := CASE WHEN OLD.kind = 'succession' THEN 2 ELSE 1 END;
    SELECT count(*) FILTER (WHERE a.decision = 'approve'), count(*) FILTER (WHERE a.decision = 'deny'), count(*) FILTER (WHERE a.decision = 'approve' AND a.approver_kind <> 'custodian')
      INTO approved, denied, wrong_kind
      FROM recovery_approvals a WHERE a.tenant_id = OLD.tenant_id AND a.recovery_id = OLD.recovery_id;
    IF approved < needed OR denied > 0 OR (OLD.kind = 'succession' AND wrong_kind > 0) THEN
      RAISE EXCEPTION 'recovery_approvals_insufficient' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.state = 'completed' AND (NEW.completion_action IS NULL OR NEW.completion_result IS DISTINCT FROM 'ok') THEN
    RAISE EXCEPTION 'recovery_completion_incomplete' USING ERRCODE = '23514';
  END IF;
  -- Fullføringshandlingen følger kind NØYAKTIG (K7, A-L7): tapt enhet = innrullingsbillett, ny passnøkkel = tilbakestilt passnøkkel, kontogjenoppretting = begge, succession = capabilities (og minst én finnes).
  IF NEW.state = 'completed' THEN
    IF NEW.completion_action IS DISTINCT FROM (CASE OLD.kind WHEN 'lost_device' THEN 'issue_enrollment_ticket' WHEN 'new_passkey' THEN 'reset_passkey' WHEN 'account_recovery' THEN 'issue_ticket_and_reset_passkey' ELSE 'grant_succession_capabilities' END) THEN
      RAISE EXCEPTION 'recovery_completion_action_kind_mismatch' USING ERRCODE = '23514';
    END IF;
    IF OLD.kind = 'succession' AND NOT EXISTS (SELECT 1 FROM succession_capabilities c WHERE c.tenant_id = OLD.tenant_id AND c.recovery_id = OLD.recovery_id) THEN
      RAISE EXCEPTION 'recovery_succession_without_capabilities' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.state <> 'completed' AND (NEW.completion_action IS DISTINCT FROM OLD.completion_action OR NEW.completion_result IS DISTINCT FROM OLD.completion_result) THEN
    RAISE EXCEPTION 'recovery_completion_early' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER recovery_requests_guard
  BEFORE INSERT OR UPDATE ON recovery_requests
  FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_requests_guard();

-- Ingen sletting av en recovery (heller ikke admin uten å avslå triggeren eksplisitt): sporingsbevis.
CREATE FUNCTION jarvis_recovery_no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'recovery_evidence_append_only: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER recovery_requests_no_delete BEFORE DELETE ON recovery_requests FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER recovery_requests_no_truncate BEFORE TRUNCATE ON recovery_requests FOR EACH STATEMENT EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER recovery_notifications_no_delete BEFORE DELETE ON recovery_notifications FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER recovery_notifications_no_truncate BEFORE TRUNCATE ON recovery_notifications FOR EACH STATEMENT EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER recovery_approvals_no_delete BEFORE UPDATE OR DELETE ON recovery_approvals FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER recovery_approvals_no_truncate BEFORE TRUNCATE ON recovery_approvals FOR EACH STATEMENT EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER recovery_contacts_no_delete BEFORE DELETE ON recovery_contacts FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER recovery_contacts_no_truncate BEFORE TRUNCATE ON recovery_contacts FOR EACH STATEMENT EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER succession_capabilities_no_delete BEFORE DELETE ON succession_capabilities FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_no_delete();
CREATE TRIGGER succession_capabilities_no_truncate BEFORE TRUNCATE ON succession_capabilities FOR EACH STATEMENT EXECUTE FUNCTION jarvis_recovery_no_delete();

-- Innsettingsvakt for godkjenninger: recoveryen MÅ være i `awaiting_approval` (nedkjølingen er utløpt), en vanlig recovery godtar ikke en custodian-godkjenning fra subjektet selv, en succession godtar KUN custodians (aktive i tenanten),
-- og subjektet kan aldri godkjenne sin egen recovery. Tidspunktet settes av databasen.
CREATE FUNCTION jarvis_recovery_approvals_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  req record;
BEGIN
  SELECT r.state, r.kind, r.person_id INTO req FROM recovery_requests r WHERE r.tenant_id = NEW.tenant_id AND r.recovery_id = NEW.recovery_id;
  IF NOT FOUND OR req.state IS DISTINCT FROM 'awaiting_approval' THEN
    RAISE EXCEPTION 'recovery_approval_state_invalid' USING ERRCODE = '23514';
  END IF;
  IF NEW.approver_ref = 'person:' || req.person_id THEN
    RAISE EXCEPTION 'recovery_self_approval' USING ERRCODE = '23514';
  END IF;
  IF req.kind = 'succession' THEN
    IF NEW.approver_kind <> 'custodian' OR NOT EXISTS (SELECT 1 FROM succession_custodians c WHERE c.tenant_id = NEW.tenant_id AND c.person_id = substr(NEW.approver_ref, 8) AND c.status = 'active') THEN
      RAISE EXCEPTION 'recovery_succession_custodian_required' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM succession_tenants s WHERE s.tenant_id = NEW.tenant_id AND s.enabled) THEN
      RAISE EXCEPTION 'recovery_succession_not_enabled' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.approver_kind = 'custodian' THEN
    RAISE EXCEPTION 'recovery_custodian_only_for_succession' USING ERRCODE = '23514';
  END IF;
  NEW.decided_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER recovery_approvals_insert_guard BEFORE INSERT ON recovery_approvals FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_approvals_insert_guard();

-- Capability-vakten (K7): en tildeling kan KUN opprettes mot en GODKJENT succession, til en custodian som faktisk godkjente den og fortsatt er aktiv, og kan etterpå kun tilbakekalles (`revoked_at` settes én gang, av databasens klokke).
-- Tildelingstidspunktet er databasens; utløpet er uforanderlig (og er alltid satt og høyst 30 døgn: CHECK over). Gjelder ALLE roller: ikke engang admin-banen kan gi en capability utenfor en godkjent succession eller til en som ikke godkjente.
CREATE FUNCTION jarvis_succession_capabilities_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  req record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT r.kind, r.state INTO req FROM recovery_requests r WHERE r.tenant_id = NEW.tenant_id AND r.recovery_id = NEW.recovery_id;
    IF NOT FOUND OR req.kind IS DISTINCT FROM 'succession' OR req.state IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'succession_capability_state_invalid' USING ERRCODE = '23514';
    END IF;
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'succession_capability_insert_revoked' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM recovery_approvals a WHERE a.tenant_id = NEW.tenant_id AND a.recovery_id = NEW.recovery_id AND a.decision = 'approve' AND a.approver_kind = 'custodian' AND a.approver_ref = 'person:' || NEW.person_id)
       OR NOT EXISTS (SELECT 1 FROM succession_custodians c WHERE c.tenant_id = NEW.tenant_id AND c.person_id = NEW.person_id AND c.status = 'active') THEN
      RAISE EXCEPTION 'succession_capability_beneficiary_invalid' USING ERRCODE = '23514';
    END IF;
    NEW.granted_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.recovery_id IS DISTINCT FROM OLD.recovery_id OR NEW.person_id IS DISTINCT FROM OLD.person_id OR NEW.capability IS DISTINCT FROM OLD.capability
     OR NEW.granted_at IS DISTINCT FROM OLD.granted_at OR NEW.capability_expires_at IS DISTINCT FROM OLD.capability_expires_at THEN
    RAISE EXCEPTION 'succession_capability_immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'succession_capability_update_invalid' USING ERRCODE = '23514';
  END IF;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER succession_capabilities_guard BEFORE INSERT OR UPDATE ON succession_capabilities FOR EACH ROW EXECUTE FUNCTION jarvis_succession_capabilities_guard();

-- Varsel-radene: kun `queued -> sent|failed` (aldri tilbake, aldri en sendt rad som feiler), og identiteten er uforanderlig.
CREATE FUNCTION jarvis_recovery_notifications_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state IS DISTINCT FROM 'queued' OR NEW.sent_at IS NOT NULL OR NEW.outcome_code IS NOT NULL THEN
      RAISE EXCEPTION 'recovery_notification_insert_state_invalid' USING ERRCODE = '23514';
    END IF;
    NEW.queued_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.recovery_id IS DISTINCT FROM OLD.recovery_id OR NEW.seq IS DISTINCT FROM OLD.seq OR NEW.target_role IS DISTINCT FROM OLD.target_role
     OR NEW.contact_ref IS DISTINCT FROM OLD.contact_ref OR NEW.channel_kind IS DISTINCT FROM OLD.channel_kind OR NEW.purpose IS DISTINCT FROM OLD.purpose OR NEW.queued_at IS DISTINCT FROM OLD.queued_at THEN
    RAISE EXCEPTION 'recovery_notification_identity_immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.state <> 'queued' OR NEW.state NOT IN ('sent', 'failed') THEN
    RAISE EXCEPTION 'recovery_notification_illegal_transition: % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'sent' THEN
    NEW.sent_at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER recovery_notifications_guard BEFORE INSERT OR UPDATE ON recovery_notifications FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_notifications_guard();

-- Kontaktene: lovlige kanter (pending_test -> active|removed, pending_change -> active|removed, active -> superseded|removed), uforanderlig peker og eier, og at en erstatning aldri kan aktiveres før nedkjølingen er utløpt (databasens klokke) og testen er bekreftet.
CREATE FUNCTION jarvis_recovery_contacts_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  edge_ok boolean;
  predecessor record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state NOT IN ('pending_test', 'pending_change') OR NEW.test_confirmed_at IS NOT NULL OR NEW.old_contact_notified_at IS NOT NULL OR NEW.activated_at IS NOT NULL OR NEW.removed_at IS NOT NULL
       OR NEW.test_bad_codes <> 0 OR NEW.test_bad_in_window <> 0 OR NEW.test_sends_in_window <> 0 OR NEW.test_bad_window_start IS NOT NULL OR NEW.test_send_window_start IS NOT NULL THEN
      RAISE EXCEPTION 'recovery_contact_insert_state_invalid' USING ERRCODE = '23514';
    END IF;
    IF NEW.state = 'pending_change' THEN
      -- Et bytte avløser en AKTIV kontakt (eller en som er fjernet siste 24 timer, se under) for samme person: aldri en annens og aldri en som aldri var aktiv.
      SELECT p.state, p.activated_at, p.removed_at INTO predecessor FROM recovery_contacts p WHERE p.tenant_id = NEW.tenant_id AND p.contact_id = NEW.supersedes_contact_id AND p.person_id = NEW.person_id;
      IF NOT FOUND OR NOT (predecessor.state = 'active' OR (predecessor.state = 'removed' AND predecessor.activated_at IS NOT NULL)) THEN
        RAISE EXCEPTION 'recovery_contact_supersedes_invalid' USING ERRCODE = '23514';
      END IF;
      -- Nedkjølingen for en kontaktendring: minst 24 timer fra databasens klokke (en erstatning aktiveres aldri før den gamle kontakten har fått tid til å reagere).
      NEW.activate_after := clock_timestamp() + interval '24 hours';
    ELSIF EXISTS (SELECT 1 FROM recovery_contacts r WHERE r.tenant_id = NEW.tenant_id AND r.person_id = NEW.person_id AND r.state = 'removed' AND r.activated_at IS NOT NULL AND r.removed_at > clock_timestamp() - interval '24 hours') THEN
      -- A-L1: en kontakt som var aktiv og er fjernet siste 24 timer kan ikke erstattes av en ny uten bytte-løpet (remove + register omgikk nedkjølingen og varselet).
      RAISE EXCEPTION 'recovery_contact_recent_removal' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.contact_id IS DISTINCT FROM OLD.contact_id OR NEW.person_id IS DISTINCT FROM OLD.person_id OR NEW.channel_kind IS DISTINCT FROM OLD.channel_kind
     OR NEW.secret_path IS DISTINCT FROM OLD.secret_path OR NEW.secret_key IS DISTINCT FROM OLD.secret_key OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.supersedes_contact_id IS DISTINCT FROM OLD.supersedes_contact_id OR NEW.activate_after IS DISTINCT FROM OLD.activate_after
     OR NEW.activated_at IS DISTINCT FROM OLD.activated_at OR NEW.removed_at IS DISTINCT FROM OLD.removed_at THEN
    RAISE EXCEPTION 'recovery_contact_identity_immutable' USING ERRCODE = '23514';
  END IF;
  -- Avbrytskoden til den gamle kontakten kan KUN byttes mens varselet ikke er levert (en sending som feilet leverte aldri den forrige koden); etter levering er den uforanderlig.
  IF NEW.change_token_hash IS DISTINCT FROM OLD.change_token_hash AND NOT (OLD.state = 'pending_change' AND NEW.state = 'pending_change' AND OLD.old_contact_notified_at IS NULL AND NEW.change_token_hash IS NOT NULL) THEN
    RAISE EXCEPTION 'recovery_contact_identity_immutable' USING ERRCODE = '23514';
  END IF;
  -- Varselet til den gamle kontakten: settes ÉN gang av databasens klokke (etter en vellykket levering), kun for et ventende bytte, og kan aldri endres eller fjernes.
  IF NEW.old_contact_notified_at IS DISTINCT FROM OLD.old_contact_notified_at THEN
    IF OLD.old_contact_notified_at IS NOT NULL OR NEW.old_contact_notified_at IS NULL OR OLD.state <> 'pending_change' OR NEW.state <> 'pending_change' THEN
      RAISE EXCEPTION 'recovery_contact_notified_invalid' USING ERRCODE = '23514';
    END IF;
    NEW.old_contact_notified_at := clock_timestamp();
  END IF;
  IF OLD.test_confirmed_at IS NOT NULL AND NEW.test_confirmed_at IS DISTINCT FROM OLD.test_confirmed_at THEN
    RAISE EXCEPTION 'recovery_contact_test_immutable' USING ERRCODE = '23514';
  END IF;
  -- Forsøksgrensene (A-L8): tellerne vokser kun i en ventende tilstand, et vindu (1 time, databasens klokke) kan bare startes på nytt når timen er gått, og vinduets teller starter da på 1. Takene (3 utsendelser, 5 gale koder i vinduet,
  -- 10 gale totalt) står som CHECK; en gal kode teller alltid i både vinduet og totalen.
  IF NEW.test_bad_codes IS DISTINCT FROM OLD.test_bad_codes OR NEW.test_bad_in_window IS DISTINCT FROM OLD.test_bad_in_window OR NEW.test_bad_window_start IS DISTINCT FROM OLD.test_bad_window_start THEN
    IF OLD.state NOT IN ('pending_test', 'pending_change') OR NEW.test_bad_codes <> OLD.test_bad_codes + 1 THEN
      RAISE EXCEPTION 'recovery_contact_attempts_invalid' USING ERRCODE = '23514';
    END IF;
    IF OLD.test_bad_window_start IS NOT NULL AND clock_timestamp() - OLD.test_bad_window_start < interval '1 hour' THEN
      IF NEW.test_bad_in_window <> OLD.test_bad_in_window + 1 OR NEW.test_bad_window_start IS DISTINCT FROM OLD.test_bad_window_start THEN
        RAISE EXCEPTION 'recovery_contact_attempts_invalid' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.test_bad_in_window <> 1 THEN
      RAISE EXCEPTION 'recovery_contact_attempts_invalid' USING ERRCODE = '23514';
    ELSE
      NEW.test_bad_window_start := clock_timestamp();
    END IF;
  END IF;
  -- En utsendelse kjennes på `test_sent_at` (ikke bare på telleren): en utsendelse som starter et nytt vindu mens telleren allerede stod på 1 endrer ingen teller, men MÅ likevel flytte vinduets start (ellers ville telleren aldri vokse og taket aldri slå inn).
  IF NEW.test_sends_in_window IS DISTINCT FROM OLD.test_sends_in_window OR NEW.test_send_window_start IS DISTINCT FROM OLD.test_send_window_start OR NEW.test_sent_at IS DISTINCT FROM OLD.test_sent_at THEN
    IF OLD.state NOT IN ('pending_test', 'pending_change') THEN
      RAISE EXCEPTION 'recovery_contact_attempts_invalid' USING ERRCODE = '23514';
    END IF;
    IF OLD.test_send_window_start IS NOT NULL AND clock_timestamp() - OLD.test_send_window_start < interval '1 hour' THEN
      IF NEW.test_sends_in_window <> OLD.test_sends_in_window + 1 OR NEW.test_send_window_start IS DISTINCT FROM OLD.test_send_window_start THEN
        RAISE EXCEPTION 'recovery_contact_attempts_invalid' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.test_sends_in_window <> 1 THEN
      RAISE EXCEPTION 'recovery_contact_attempts_invalid' USING ERRCODE = '23514';
    ELSE
      NEW.test_send_window_start := clock_timestamp();
    END IF;
  END IF;
  IF NEW.state = OLD.state THEN
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
  END IF;
  edge_ok := CASE OLD.state
    WHEN 'pending_test' THEN NEW.state IN ('active', 'removed')
    WHEN 'pending_change' THEN NEW.state IN ('active', 'removed')
    WHEN 'active' THEN NEW.state IN ('superseded', 'removed')
    ELSE false
  END;
  IF NOT edge_ok THEN
    RAISE EXCEPTION 'recovery_contact_illegal_transition: % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
  END IF;
  -- Et bytte aktiveres først når nedkjølingen er ute (databasens klokke), testen er bekreftet OG den gamle kontakten har fått varselet.
  IF OLD.state = 'pending_change' AND NEW.state = 'active' AND (OLD.activate_after > clock_timestamp() OR NEW.test_confirmed_at IS NULL OR OLD.old_contact_notified_at IS NULL) THEN
    RAISE EXCEPTION 'recovery_contact_change_not_ready' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'active' THEN
    NEW.activated_at := clock_timestamp();
  END IF;
  IF NEW.state = 'removed' THEN
    NEW.removed_at := clock_timestamp();
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER recovery_contacts_guard BEFORE INSERT OR UPDATE ON recovery_contacts FOR EACH ROW EXECUTE FUNCTION jarvis_recovery_contacts_guard();
