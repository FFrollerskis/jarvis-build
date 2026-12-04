-- WP-MC4a (HF3 MC-4 del a, D-497): DEVICE TRUST. EXPAND-ONLY og append-only (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data). Flagget `JARVIS_MC_DEVICE_TRUST` (off/observe/enforce) styrer hva KODEN gjor med
-- kolonnene her; databasevaktene under gjelder alltid (de er en vakt mot FEIL kodeveier, ikke mot en kompromittert runtime: den kan sette tillatelsesvariabelen selv, akkurat som i WP-S1).
--
-- HVA: en enhet far en tillitstilstand (`trusted`, `limited`, `revoked`) ved siden av dagens `revoked_at` (063): `trust_state = 'revoked'` <=> `revoked_at IS NOT NULL` (CHECK, ikke bare en trigger). Alle ELDRE kodeveier som setter `revoked_at`
-- (`DeviceService.revokeDeviceKeyOn`, en rå INSERT av en tilbakekalt rad, admin-SQL) holder tilstanden i takt automatisk (triggerne under), sa den eksisterende SQL-en er uendret og flagg AV er atferdslik main. `revoked` er TERMINAL (ny innrulling
-- krever en ny nokkel, som i 063/JARVIS-050). To nye tabeller: `device_posture_evidence` (hva serveren vet om enheten: versjoner, innrullingsmate, attestering; kort, validert verdi, aldri fritekst) og `device_trust_events` (append-only historikk,
-- ogsa for admin).
--
-- BAKFYLL (idempotent og fail-safe): en ikke-tilbakekalt enhet far `trusted` (samme tillit som i dag: ingenting blir mer eller mindre mektig av migrasjonen), en tilbakekalt far `revoked`. At `trusted` er riktig standard (og ikke minste tillit, som S1 valgte
-- for `legacy_unknown`) er bevisst: S1 gjaldt hvilke KANALER en ukjent TYPE far (en egenskap en eier kan rette), mens tillitstilstanden her er en ekstra nedgraderingsmulighet; manglende posture-evidence gjor en enhet uansett IKKE fullt betrodd for hoyrisiko
-- (klasse C og D krever verifisert innrullingsmate, se contracts `DEFAULT_DEVICE_TRUST_POLICY`). En historikkrad per enhet beskriver dagens tilstand («historikk starter her»), ikke en rekonstruksjon.
--
-- Klassifisering (MC8a): begge nye tabeller er ORG_OWNED (tenant-eid, RLS FORCE med WITH CHECK). Rettigheter (minste privilegium): runtime-rollen far IKKE UPDATE/DELETE/TRUNCATE pa historikken, og kun SELECT/INSERT (+ UPDATE av tre kolonner) pa evidensen.
-- Ingen SECURITY DEFINER; HVER ny triggerfunksjon har `SET search_path = pg_catalog, public, pg_temp` i sin EGEN definisjon (WP-SHADOW1: en senere ALTER-FUNCTION-loop dekker ikke rekkefolgen pa en eksisterende database).
--
-- Rollback: forover-only (migratoren har ingen ned-migrasjoner). Kolonnene og tabellene kan sta urort: eldre kode ignorerer dem, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC4A_DEVICE_TRUST.md.

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 1) devices: tillitstilstand (expand) og bakfyll
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

ALTER TABLE devices
  ADD COLUMN trust_state        text        NOT NULL DEFAULT 'trusted',
  ADD COLUMN trust_state_source text        NOT NULL DEFAULT 'default',
  ADD COLUMN trust_changed_at   timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN trust_changed_by   text,
  ADD COLUMN trust_reason_code  text        NOT NULL DEFAULT 'initial_enrollment';

-- Bakfyll FOR CHECK-ene og triggerne finnes (en bakfylling er ikke en overgang: ingen historikk-/revisjonsrader fra disse to setningene; historikken skrives i punkt 4). Begge er idempotente: kun rader som fortsatt har kolonnestandardene
-- (kilde `default`) endres, sa en endring etter migrasjonen aldri overskrives.
UPDATE devices SET trust_state = 'revoked', trust_state_source = 'migration', trust_reason_code = 'backfill_revoked', trust_changed_at = revoked_at
 WHERE revoked_at IS NOT NULL AND trust_state_source = 'default';
UPDATE devices SET trust_state_source = 'migration', trust_reason_code = 'backfill_active'
 WHERE revoked_at IS NULL AND trust_state_source = 'default';

-- Lukkede lister og sammenhengen mellom dem. (tilstand, kilde, arsak) er de 16 lovlige triplene (speilet av `DEVICE_TRUST_SOURCE_REASONS` og `DEVICE_TRUST_REASON_STATE` i contracts; en databasetest gar gjennom alle 288 kombinasjoner): en arsak
-- beskriver alltid den NAVAERENDE tilstanden, og `revoked` na kun via kilden `revocation` (nokkelen er fjernet) eller bakfyllingen.
ALTER TABLE devices
  ADD CONSTRAINT devices_trust_state_ck CHECK (trust_state IN ('trusted', 'limited', 'revoked')),
  ADD CONSTRAINT devices_trust_state_source_ck CHECK (trust_state_source IN ('default', 'migration', 'owner', 'posture_policy', 'signal', 'revocation')),
  ADD CONSTRAINT devices_trust_reason_code_ck CHECK (trust_reason_code IN (
    'initial_enrollment', 'backfill_active', 'backfill_revoked', 'owner_downgraded', 'owner_restored', 'owner_revoked', 'app_version_below_minimum', 'os_version_below_minimum',
    'posture_restored', 'recovery_started', 'login_anomaly', 'stepup_anomaly', 'org_tamper_suspected', 'key_revoked', 'legacy_null_key', 'revoke_all')),
  ADD CONSTRAINT devices_trust_triple_ck CHECK ((trust_state, trust_state_source, trust_reason_code) IN (
    ('trusted', 'default', 'initial_enrollment'),
    ('trusted', 'migration', 'backfill_active'),
    ('revoked', 'migration', 'backfill_revoked'),
    ('limited', 'owner', 'owner_downgraded'),
    ('trusted', 'owner', 'owner_restored'),
    ('limited', 'posture_policy', 'app_version_below_minimum'),
    ('limited', 'posture_policy', 'os_version_below_minimum'),
    ('trusted', 'posture_policy', 'posture_restored'),
    ('limited', 'signal', 'recovery_started'),
    ('limited', 'signal', 'login_anomaly'),
    ('limited', 'signal', 'stepup_anomaly'),
    ('limited', 'signal', 'org_tamper_suspected'),
    ('revoked', 'revocation', 'key_revoked'),
    ('revoked', 'revocation', 'legacy_null_key'),
    ('revoked', 'revocation', 'owner_revoked'),
    ('revoked', 'revocation', 'revoke_all'))),
  ADD CONSTRAINT devices_trust_revoked_sync_ck CHECK ((trust_state = 'revoked') = (revoked_at IS NOT NULL)),
  -- Hvem som endret tilstanden: `person:<person_id>` (en eier-handling) eller `system:<kilde>`; aldri fritekst.
  ADD CONSTRAINT devices_trust_changed_by_ck CHECK (trust_changed_by IS NULL OR trust_changed_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$');

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 2) device_posture_evidence: hva serveren vet om enheten (kort, validert, med utlop)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- En rad per (enhet, evidenstype, kilde): en ny observasjon fra samme kilde ERSTATTER den forrige (verdi, tidspunkt, utlop), sa raden aldri vokser. `value` er KORT og VALIDERT per type (punktdelt tall, `familie:versjon` eller et ord fra en lukket
-- liste): INGEN fritekst og ingen personopplysninger. En klient kan KUN rapportere versjoner (`client_reported`, lav tillit alene); innrullingsmate og sist sett er server-observert; en attestering kommer kun fra en attestert kilde (attestert er IKKE
-- klient-oppgitt). Innrullingsmaten LEDES i tillegg av `devices.device_kind_source` uten lagring (contracts `deriveEnrollmentEvidence`). Utlop: evidensen gjelder sa lenge `expires_at > na`.
-- jarvis-class: device_posture_evidence ORG_OWNED
CREATE TABLE device_posture_evidence (
  tenant_id     text        NOT NULL,
  device_id     text        NOT NULL,
  evidence_kind text        NOT NULL CHECK (evidence_kind IN ('app_version', 'os_version', 'attestation', 'enrollment_method', 'last_seen')),
  value         text        NOT NULL CHECK (char_length(value) BETWEEN 1 AND 40),
  source        text        NOT NULL CHECK (source IN ('client_reported', 'server_observed', 'attested')),
  observed_at   timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, device_id, evidence_kind, source),
  CONSTRAINT device_posture_evidence_device_fk FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, device_id) ON DELETE CASCADE,
  CONSTRAINT device_posture_evidence_value_ck CHECK (
       (evidence_kind = 'app_version' AND value ~ '^[0-9]{1,6}(\.[0-9]{1,6}){0,3}$')
    OR (evidence_kind = 'os_version' AND value ~ '^(ios|ipados|macos|watchos|windows|linux|android|other):[0-9]{1,6}(\.[0-9]{1,6}){0,3}$')
    OR (evidence_kind = 'attestation' AND value IN ('passed', 'failed'))
    OR (evidence_kind = 'enrollment_method' AND value IN ('enrollment_ticket', 'trusted_provisioning', 'device_proof'))
    OR (evidence_kind = 'last_seen' AND value = 'seen')),
  CONSTRAINT device_posture_evidence_source_ck CHECK (
       evidence_kind IN ('app_version', 'os_version')
    OR (evidence_kind = 'attestation' AND source = 'attested')
    OR (evidence_kind IN ('enrollment_method', 'last_seen') AND source = 'server_observed')),
  CONSTRAINT device_posture_evidence_expiry_ck CHECK (expires_at > observed_at)
);

ALTER TABLE device_posture_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_posture_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY device_posture_evidence_tenant ON device_posture_evidence
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Minste privilegium: lese, opprette og fornye (verdi/tidspunkter). Aldri flytte en rad (tenant, enhet, type, kilde), DELETE, TRUNCATE, REFERENCES eller TRIGGER.
GRANT SELECT, INSERT ON device_posture_evidence TO jarvis_app;
GRANT UPDATE (value, observed_at, expires_at) ON device_posture_evidence TO jarvis_app;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 3) device_trust_events: append-only historikk (ogsa for admin)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- En rad per ENDRING av `devices.trust_state` (skrevet av databasevakten i samme setning, uansett kodevei). `from_state` er NULL kun for bakfyllingen («historikk starter her»); en ny enhet har ingen rad for den er endret forste gang (starttilstanden er
-- `trusted`). `actor_ref` er `person:<id>` eller `system:<kilde>`, `correlation` en kort referanse som knytter flere rader til EN operasjon (f.eks. en «logg ut alle enheter»). Aldri token, nokkel eller fritekst.
-- jarvis-class: device_trust_events ORG_OWNED
CREATE TABLE device_trust_events (
  event_id    bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id   text        NOT NULL REFERENCES tenants (tenant_id),
  -- Fiks-runde 1 (A-H1): INGEN ovre lengdegrense. Innrullingen (`DeviceEnrollmentRequestSchema`) godtar enhver ikke-tom `device_id`, og hendelsesskriveren under skriver en rad ved HVER tilbakekalling: en CHECK strengere enn det oppstroms
  -- skrivere godtar gjor en enhet umulig a tilbakekalle (og velter hele «logg ut alle enheter»-transaksjonen). `wpmc4a-fix1-grammar-drift` sammenligner hver CHECK her mot den oppstroms grammatikken.
  device_id   text        NOT NULL CHECK (char_length(device_id) >= 1),
  from_state  text        CHECK (from_state IS NULL OR from_state IN ('trusted', 'limited')),
  to_state    text        NOT NULL CHECK (to_state IN ('trusted', 'limited', 'revoked')),
  source      text        NOT NULL CHECK (source IN ('default', 'migration', 'owner', 'posture_policy', 'signal', 'revocation')),
  reason_code text        NOT NULL CHECK (reason_code IN (
    'initial_enrollment', 'backfill_active', 'backfill_revoked', 'owner_downgraded', 'owner_restored', 'owner_revoked', 'app_version_below_minimum', 'os_version_below_minimum',
    'posture_restored', 'recovery_started', 'login_anomaly', 'stepup_anomaly', 'org_tamper_suspected', 'key_revoked', 'legacy_null_key', 'revoke_all')),
  actor_ref   text        NOT NULL CHECK (actor_ref ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  correlation text        CHECK (correlation IS NULL OR correlation ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT device_trust_events_triple_ck CHECK ((to_state, source, reason_code) IN (
    ('trusted', 'default', 'initial_enrollment'),
    ('trusted', 'migration', 'backfill_active'),
    ('revoked', 'migration', 'backfill_revoked'),
    ('limited', 'owner', 'owner_downgraded'),
    ('trusted', 'owner', 'owner_restored'),
    ('limited', 'posture_policy', 'app_version_below_minimum'),
    ('limited', 'posture_policy', 'os_version_below_minimum'),
    ('trusted', 'posture_policy', 'posture_restored'),
    ('limited', 'signal', 'recovery_started'),
    ('limited', 'signal', 'login_anomaly'),
    ('limited', 'signal', 'stepup_anomaly'),
    ('limited', 'signal', 'org_tamper_suspected'),
    ('revoked', 'revocation', 'key_revoked'),
    ('revoked', 'revocation', 'legacy_null_key'),
    ('revoked', 'revocation', 'owner_revoked'),
    ('revoked', 'revocation', 'revoke_all'))),
  -- Kun LOVLIGE kanter (speiler `isLegalTrustTransition`); `revoked` er terminal og en tilstand til seg selv er ingen overgang. Unntaket er en ny BEGRENSENDE hendelse (eier-nedgradering eller signal) mot en enhet som allerede er `limited`
  -- (fiks-runde 1, A-M1): tilstanden er den samme, men arsaken er ny og skal ha historikk og revisjon (`limited>limited`, kun kildene `owner` og `signal`; posture kan aldri fornye en begrensning).
  CONSTRAINT device_trust_events_edge_ck CHECK (from_state IS NULL OR (from_state || '>' || to_state) IN ('trusted>limited', 'limited>trusted', 'trusted>revoked', 'limited>revoked')
    OR (from_state = 'limited' AND to_state = 'limited' AND source IN ('owner', 'signal'))),
  -- `from_state` er NULL for bakfyllingen og kun for den.
  CONSTRAINT device_trust_events_first_ck CHECK ((from_state IS NULL) = (source = 'migration')),
  -- En eier-handling bærer alltid hvem (en person); øvrige kilder er systemet.
  CONSTRAINT device_trust_events_owner_actor_ck CHECK (source <> 'owner' OR actor_ref LIKE 'person:%')
);
CREATE INDEX device_trust_events_device_idx ON device_trust_events (tenant_id, device_id, event_id);

ALTER TABLE device_trust_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_trust_events FORCE ROW LEVEL SECURITY;
CREATE POLICY device_trust_events_tenant ON device_trust_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Kun lesing og innsetting (databasevakten skriver radene som den som endrer tilstanden); aldri UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT ON device_trust_events TO jarvis_app;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 4) Vakter (vanlige triggere, INVOKER, fast search_path i HVER definisjon)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Historikken kan aldri endres eller slettes, heller ikke av admin eller en superbruker uten a avslå triggeren eksplisitt.
CREATE FUNCTION jarvis_device_trust_events_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER device_trust_events_append_only
  BEFORE UPDATE OR DELETE ON device_trust_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_device_trust_events_append_only();
CREATE TRIGGER device_trust_events_no_truncate
  BEFORE TRUNCATE ON device_trust_events
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_device_trust_events_append_only();

-- Innsettingsvakt (runtime): en hendelse MA beskrive enhetens FAKTISKE tilstand (`to_state` = `devices.trust_state`) og kjede seg pa forrige hendelse (`from_state` = forrige `to_state`). Da kan en kompromittert runtime ikke forfalske historikk;
-- den kan bare skrive det som faktisk har skjedd. Tidspunktet settes av databasen. Admin-banen (bakfyll, restore, superbruker/BYPASSRLS) er uberort, som for org-historikken (160).
CREATE FUNCTION jarvis_device_trust_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  current_state text;
  last_to       text;
BEGIN
  IF COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false) THEN
    RETURN NEW;
  END IF;
  SELECT d.trust_state INTO current_state FROM devices d WHERE d.tenant_id = NEW.tenant_id AND d.device_id = NEW.device_id;
  IF current_state IS NULL THEN
    RAISE EXCEPTION 'device_trust_event_device_unknown: %', NEW.device_id USING ERRCODE = '23514';
  END IF;
  IF current_state IS DISTINCT FROM NEW.to_state THEN
    RAISE EXCEPTION 'device_trust_event_state_mismatch: %', NEW.device_id USING ERRCODE = '23514';
  END IF;
  SELECT e.to_state INTO last_to FROM device_trust_events e WHERE e.tenant_id = NEW.tenant_id AND e.device_id = NEW.device_id ORDER BY e.event_id DESC LIMIT 1;
  IF last_to IS NOT NULL AND NEW.from_state IS DISTINCT FROM last_to THEN
    RAISE EXCEPTION 'device_trust_event_chain_broken: %', NEW.device_id USING ERRCODE = '23514';
  END IF;
  NEW.at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER device_trust_events_insert_guard
  BEFORE INSERT ON device_trust_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_device_trust_events_insert_guard();

-- INSERT-vakt pa devices: en rad som settes inn tilbakekalt (admin-SQL, restore, eldre tester) er `revoked` i takt (tilstanden FOLGER `revoked_at`, aldri omvendt). En inkonsistent kombinasjon (`revoked` uten `revoked_at`) avvises av CHECK-en.
CREATE FUNCTION jarvis_devices_trust_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.revoked_at IS NOT NULL AND NEW.trust_state IS DISTINCT FROM 'revoked' THEN
    NEW.trust_state := 'revoked';
    NEW.trust_state_source := 'revocation';
    NEW.trust_reason_code := CASE WHEN NEW.revoked_reason = 'legacy_null_key' THEN 'legacy_null_key' ELSE 'key_revoked' END;
    NEW.trust_changed_at := NEW.revoked_at;
    NEW.trust_changed_by := NULL;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER devices_trust_insert_guard
  BEFORE INSERT ON devices
  FOR EACH ROW EXECUTE FUNCTION jarvis_devices_trust_insert_guard();

-- Tilstandsvakt pa devices (kjører kun nar en tillitskolonne eller `revoked_at` endres: en endring av `kind`, nokkel eller type utlöser den aldri).
--  * `revoked_at` satt (NULL -> verdi) = tilbakekalling: tilstanden blir `revoked` av seg selv (kilde `revocation`), uansett hvilken kode som gjorde det. Den vaktede tjenestestien kan gi en rikere arsak/aktor/korrelasjon via de transaksjonslokale
--    variablene `jarvis.device_trust_reason`/`_actor`/`_correlation` (en ugyldig arsak avvises av CHECK-en). Arsaken ma uansett vaere en `revoked`-arsak.
--  * `revoked` er TERMINAL: enhver endring av tillitskolonnene eller `revoked_at` pa en tilbakekalt enhet avvises (ogsa med tillatelse).
--  * enhver ANNEN endring av tilstand/metadata krever `jarvis.device_trust_change = 'on'` (satt kun av tjenestestien, transaksjonslokalt), er en lovlig kant (`trusted <-> limited`), kommer fra en lovlig kilde (`owner`, `posture_policy`, `signal`; et
--    signal kan aldri gjenopprette; en eier-endring bærer alltid hvem) og kan ikke bare endre metadata. Tidspunktet settes av serveren.
--  * unntaket (fiks-runde 1, A-M1): en NY BEGRENSENDE hendelse mot en enhet som allerede er `limited` (`limited -> limited`, kilde `owner` eller `signal`) er en legitim metadata-endring: arsaken fornyes, tidspunktet settes (`clock_timestamp()`, sa hver
--    hendelse er adskilt) og hendelsesskriveren gir en historikkrad og en revisjonsrad. Posture kan aldri fornye en begrensning (`posture_policy` er ikke en lovlig kilde her), og en gjenoppretting via posture er KUN lovlig nar den navaerende
--    begrensningen selv skyldes posture (`app_version_below_minimum`/`os_version_below_minimum`): en eier- eller signalbegrensning kan aldri lofes av posture (A-L2).
CREATE FUNCTION jarvis_devices_trust_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  authorized  boolean := COALESCE(current_setting('jarvis.device_trust_change', true), '') = 'on';
  revoking    boolean := OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL;
  state_moved boolean := NEW.trust_state IS DISTINCT FROM OLD.trust_state;
  meta_moved  boolean := (NEW.trust_state_source, NEW.trust_changed_at, NEW.trust_changed_by, NEW.trust_reason_code)
                         IS DISTINCT FROM (OLD.trust_state_source, OLD.trust_changed_at, OLD.trust_changed_by, OLD.trust_reason_code);
  restating   boolean := OLD.trust_state = 'limited' AND NEW.trust_state = 'limited' AND NEW.trust_state_source IN ('owner', 'signal');
BEGIN
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'device_trust_revoked_is_terminal: %', OLD.device_id USING ERRCODE = '23514';
  END IF;
  IF revoking THEN
    IF state_moved AND NEW.trust_state IS DISTINCT FROM 'revoked' THEN
      RAISE EXCEPTION 'device_trust_transition_illegal: % -> % (revoked_at)', OLD.trust_state, NEW.trust_state USING ERRCODE = '23514';
    END IF;
    NEW.trust_state := 'revoked';
    NEW.trust_state_source := 'revocation';
    NEW.trust_reason_code := COALESCE(NULLIF(current_setting('jarvis.device_trust_reason', true), ''), CASE WHEN NEW.revoked_reason = 'legacy_null_key' THEN 'legacy_null_key' ELSE 'key_revoked' END);
    NEW.trust_changed_by := NULLIF(current_setting('jarvis.device_trust_actor', true), '');
    NEW.trust_changed_at := now();
  ELSIF state_moved OR meta_moved THEN
    IF NOT authorized THEN
      RAISE EXCEPTION 'device_trust_change_not_authorized: %', OLD.device_id USING ERRCODE = '23514';
    END IF;
    IF NOT state_moved AND NOT restating THEN
      RAISE EXCEPTION 'device_trust_meta_only_change: %', OLD.device_id USING ERRCODE = '23514';
    END IF;
    IF state_moved AND NOT ((OLD.trust_state || '>' || NEW.trust_state) = ANY (ARRAY['trusted>limited', 'limited>trusted'])) THEN
      RAISE EXCEPTION 'device_trust_transition_illegal: % -> %', OLD.trust_state, NEW.trust_state USING ERRCODE = '23514';
    END IF;
    IF NEW.trust_state_source NOT IN ('owner', 'posture_policy', 'signal') THEN
      RAISE EXCEPTION 'device_trust_source_illegal: %', NEW.trust_state_source USING ERRCODE = '23514';
    END IF;
    IF NEW.trust_state = 'trusted' AND NEW.trust_state_source = 'signal' THEN
      RAISE EXCEPTION 'device_trust_signal_cannot_restore: %', OLD.device_id USING ERRCODE = '23514';
    END IF;
    IF NEW.trust_state = 'trusted' AND NEW.trust_state_source = 'posture_policy' AND OLD.trust_reason_code NOT IN ('app_version_below_minimum', 'os_version_below_minimum') THEN
      RAISE EXCEPTION 'device_trust_posture_cannot_restore: %', OLD.device_id USING ERRCODE = '23514';
    END IF;
    IF NEW.trust_state_source = 'owner' AND NEW.trust_changed_by IS NULL THEN
      RAISE EXCEPTION 'device_trust_owner_requires_actor: %', OLD.device_id USING ERRCODE = '23514';
    END IF;
    NEW.trust_changed_at := CASE WHEN state_moved THEN now() ELSE clock_timestamp() END;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER devices_trust_guard
  BEFORE UPDATE ON devices
  FOR EACH ROW
  WHEN (OLD.trust_state IS DISTINCT FROM NEW.trust_state OR OLD.trust_state_source IS DISTINCT FROM NEW.trust_state_source OR OLD.trust_changed_at IS DISTINCT FROM NEW.trust_changed_at
        OR OLD.trust_changed_by IS DISTINCT FROM NEW.trust_changed_by OR OLD.trust_reason_code IS DISTINCT FROM NEW.trust_reason_code OR OLD.revoked_at IS DISTINCT FROM NEW.revoked_at)
  EXECUTE FUNCTION jarvis_devices_trust_guard();

-- Hendelsesskriver: HVER endring av `trust_state` far nøyaktig en historikkrad og en revisjonsrad (`device.trust_changed`, kun faste koder, aldri token/nokkel/PII), skrevet etter at raden er oppdatert (innsettingsvakten over ser da den faktiske tilstanden)
-- i SAMME setning, uansett kodevei (ogsa admin-SQL). Revisjonsraden bærer enhetens person (som alle enhetsrader) og aldri aktør-referansen. Fiks-runde 1 (A-M1): ogsa en fornyet begrensning (`limited -> limited`, tidspunktet `trust_changed_at` er
-- endret av vakten over) far en historikkrad og en revisjonsrad (`from` = `to` = `limited`): en eier- eller signalbegrensning forsvinner aldri uten spor, selv nar tilstanden allerede var den samme.
CREATE FUNCTION jarvis_devices_trust_event_writer() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  corr text := NULLIF(current_setting('jarvis.device_trust_correlation', true), '');
BEGIN
  INSERT INTO device_trust_events (tenant_id, device_id, from_state, to_state, source, reason_code, actor_ref, correlation)
  VALUES (NEW.tenant_id, NEW.device_id, OLD.trust_state, NEW.trust_state, NEW.trust_state_source, NEW.trust_reason_code,
          COALESCE(NEW.trust_changed_by, 'system:' || NEW.trust_state_source), corr);
  INSERT INTO audit_events (tenant_id, person_id, device_id, type, decision, reason, payload, actor_kind)
  VALUES (NEW.tenant_id, NEW.person_id, NEW.device_id, 'device.trust_changed', 'ALLOW', NEW.trust_reason_code,
          jsonb_strip_nulls(jsonb_build_object('from', OLD.trust_state, 'to', NEW.trust_state, 'source', NEW.trust_state_source, 'reason_code', NEW.trust_reason_code, 'correlation', corr)),
          'system');
  RETURN NULL;
END
$$;
CREATE TRIGGER devices_trust_event_writer
  AFTER UPDATE ON devices
  FOR EACH ROW
  WHEN (OLD.trust_state IS DISTINCT FROM NEW.trust_state OR OLD.trust_changed_at IS DISTINCT FROM NEW.trust_changed_at)
  EXECUTE FUNCTION jarvis_devices_trust_event_writer();

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 5) Bakfyll av historikken: en rad per enhet («historikk starter her», dagens tilstand)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

INSERT INTO device_trust_events (tenant_id, device_id, from_state, to_state, source, reason_code, actor_ref, correlation, at)
SELECT tenant_id, device_id, NULL, trust_state, 'migration', trust_reason_code, 'system:migration', 'migration_163', trust_changed_at
  FROM devices
 WHERE trust_state_source = 'migration';
