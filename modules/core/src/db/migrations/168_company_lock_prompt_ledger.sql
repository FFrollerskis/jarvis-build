-- WP-MC4b (HF3 MC-4 del b, DV4/DV5, §3.2/§3.4, D-496/D-497): COMPANY LOCK OG PROMPT-LEDGER. EXPAND-ONLY (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data; ingen eksisterende rad endres). Flagget `JARVIS_MC_COMPANY_LOCK`
-- (off/observe/enforce) styrer hva KODEN gjør; databasevaktene under gjelder alltid. DORMANT: ingenting skriver de nye tabellene og kolonnen før flagget er `observe` eller `enforce`.
--
-- 1. `organizations.security_tier` får et LUKKET vokabular (`standard`, `elevated`, `high`; `NULL` = `standard` = dagens regler). Kolonnen finnes fra 160 med kun et formatmønster (`organizations_security_tier_ck`). CHECK-en legges til som `NOT VALID` (gjelder alle NYE og
--    endrede rader med en gang, uten en lang lås) og valideres KUN hvis ingen eksisterende rad bryter den; en eksisterende rad med en ukjent tier-verdi gjør at validering utsettes (CHECK-en blir stående NOT VALID, og koden behandler en ukjent verdi som `high`,
--    aldri slakkere enn i dag; en driftsspørring i runbooken finner dem). Ingen rad omskrives.
-- 2. `org_lock_policies`: versjonerte, uforanderlige lock-terskler per tenant (samme modell som `authority_policies`, men et EGET format: MC-7s policyformat er uendret). En policy kan KUN stramme mot kode-standarden (`parseOrgLockPolicy`; databasen kontrollerer rammen,
--    og `policy_digest` kontrolleres ved HVER lesing). Runtime har KUN SELECT: publisering er en admin-/CLI-handling (`ops/nas/company-lock.sh`).
-- 3. `approval_prompt_events`: append-only prompt-ledger (anti-MFA-fatigue, §3.4). Hver klasse D-prompt til en godkjenner registreres (utstedt, utfall, avvist/utløpt, rate-begrenset, undertrykt) med tenant, godkjenner, verktøy/handling og `parameters_hash`
--    (SHA-256); ALDRI parametre, beløp, mottakere eller hemmeligheter.
-- 4. `session_grants.last_seen_at`: når et org-sesjons-grant sist ble brukt (kun satt med flagget PÅ; strupet til høyst én skriving per 15 s per grant). Grunnlaget for inaktivitetslåsen. Nullable, ingen standard: eksisterende rader er urørt.
-- 5. To DELVISE indekser på `audit_events` for risikotellingen (klasse D-avslag per person, `device.trust_would_deny` per enhet): ren indeksbygging, ingen rad endres.
--
-- D-64: lock-regler og prompt-ledger er JARVIS_CANONICAL. Ingen leverandør, ingen SDK. Klassifisering (MC8a): begge nye tabeller er ORG_OWNED (RLS FORCE med WITH CHECK). Ingen SECURITY DEFINER; HVER ny triggerfunksjon har `SET search_path = pg_catalog, public, pg_temp`.
--
-- Rollback: forover-only. Tabellene og kolonnen kan stå urørt (eldre kode ignorerer dem); flagget settes tilbake til `off`. Se docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md.

-- 5. Risikokilden (fiks-runde 1, A-M4; FØRST i filen: fiks-runde 2, B-M1): Company Lock teller på HVER verify i elevated/high (klasse D-avslag per person siste 10 minutter, `device.trust_would_deny` per enhet siste 60 minutter). Uten støttende indekser skanner tellingen tenantens hele hendelsesstrøm i tidsvinduet
-- (verify gikk fra 1,2 ms til 42 ms ved 150 000 rader). DELVISE indekser gjør tellingen proporsjonal med antallet MATCHENDE rader, og en rad som ikke er et klasse D-avslag eller en trust-observasjon får ingen indeksoppføring (ingen annen skrivevei på `audit_events` bremses).
-- Predikatene står BOKSTAVELIG likt i `PgCompanyLockRiskSource` (en delvis indeks brukes kun når spørringen impliserer predikatet).
-- LÅSREKKEFØLGEN (B-M1): migratoren kjører HELE filen i ÉN transaksjon, og en `ALTER TABLE` holder ACCESS EXCLUSIVE til COMMIT. Stod indeksbyggingen etter `ALTER TABLE organizations` og `ALTER TABLE session_grants`, ble innlogging og verify (som leser begge) blokkert i hele byggetiden, som er proporsjonal med `audit_events`.
-- Derfor står indeksene HER, før noen `ALTER TABLE`: byggingen holder kun en SHARE-lås på `audit_events` (skriving dit venter), og låsene på de varme tabellene tas først etter at den er ferdig. `IF NOT EXISTS`: en stor tabell kan forhåndsbygges uten skrivelås i et rolig vindu med de SAMME definisjonene
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_class_d_deny_idx ON audit_events (tenant_id, person_id, at) WHERE capability_class = 'D' AND decision = 'DENY';
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_trust_would_deny_idx ON audit_events (tenant_id, device_id, at) WHERE type = 'device.trust_would_deny';
-- (utenfor en transaksjon; en `CONCURRENTLY`-bygging som feiler etterlater en UGYLDIG indeks som må droppes og bygges på nytt), og migreringen hopper da over bygget (navnet finnes).
CREATE INDEX IF NOT EXISTS audit_events_class_d_deny_idx ON audit_events (tenant_id, person_id, at) WHERE capability_class = 'D' AND decision = 'DENY';
CREATE INDEX IF NOT EXISTS audit_events_trust_would_deny_idx ON audit_events (tenant_id, device_id, at) WHERE type = 'device.trust_would_deny';

-- 1. Tier-vokabularet (NOT VALID + betinget VALIDATE).
ALTER TABLE organizations
  ADD CONSTRAINT organizations_security_tier_vocab_ck CHECK (security_tier IS NULL OR security_tier IN ('standard', 'elevated', 'high')) NOT VALID;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM organizations WHERE security_tier IS NOT NULL AND security_tier NOT IN ('standard', 'elevated', 'high')) THEN
    ALTER TABLE organizations VALIDATE CONSTRAINT organizations_security_tier_vocab_ck;
  ELSE
    RAISE NOTICE 'organizations_security_tier_vocab_ck forblir NOT VALID: en eksisterende organisasjon har en tier utenfor vokabularet (koden behandler den som high)';
  END IF;
END
$$;

-- 4. Inaktivitetslåsen: sist brukt.
ALTER TABLE session_grants ADD COLUMN last_seen_at timestamptz;

-- (5. De to delvise indeksene på `audit_events` står FØRST i denne filen, se øverst: fiks-runde 2, B-M1.)

-- 2. Lock-terskler.
-- jarvis-class: org_lock_policies ORG_OWNED
CREATE TABLE org_lock_policies (
  tenant_id     text        NOT NULL REFERENCES tenants (tenant_id),
  version       integer     NOT NULL,
  policy        jsonb       NOT NULL,
  policy_digest text        NOT NULL,
  -- `person:<id>` (eier-handling) eller `system:<kilde>`; aldri fritekst.
  created_by    text        NOT NULL,
  -- Begrunnelsen (skannet for hemmeligheter før lagring, `clipRedacted`); aldri innholdet i selve policyen.
  reason        text        NOT NULL,
  supersedes    integer,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, version),
  CONSTRAINT org_lock_policies_version_ck CHECK (version >= 1 AND version <= 2147483647),
  CONSTRAINT org_lock_policies_supersedes_ck CHECK (((version = 1) = (supersedes IS NULL)) AND (supersedes IS NULL OR supersedes = version - 1)),
  -- Databasen kontrollerer rammen (type, format, de tre tierne som objekter, størrelse). Selve verdiene og «kun stramme»-regelen kontrolleres av koden (`parseOrgLockPolicy`) ved HVER lesing sammen med kontrollsummen.
  -- NULL-sikker (`COALESCE(<ledd>, false)`): en manglende nøkkel er FALSE, aldri NULL.
  CONSTRAINT org_lock_policies_policy_ck CHECK (
    COALESCE(jsonb_typeof(policy) = 'object', false)
    AND COALESCE(policy -> 'policy_format' = '1'::jsonb, false)
    AND COALESCE(jsonb_typeof(policy -> 'tiers') = 'object', false)
    AND COALESCE(jsonb_typeof(policy #> '{tiers,standard}') = 'object', false)
    AND COALESCE(jsonb_typeof(policy #> '{tiers,elevated}') = 'object', false)
    AND COALESCE(jsonb_typeof(policy #> '{tiers,high}') = 'object', false)
    AND COALESCE(octet_length(policy::text) <= 8192, false)),
  CONSTRAINT org_lock_policies_digest_ck CHECK (policy_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT org_lock_policies_created_by_ck CHECK (created_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT org_lock_policies_reason_ck CHECK (char_length(reason) BETWEEN 1 AND 500)
);
ALTER TABLE org_lock_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_lock_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY org_lock_policies_tenant ON org_lock_policies
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime: KUN lesing. Publisering (versjon 1 og senere) er en admin-/CLI-handling.
GRANT SELECT ON org_lock_policies TO jarvis_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON org_lock_policies FROM jarvis_app;

CREATE FUNCTION jarvis_org_lock_policies_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER org_lock_policies_append_only BEFORE UPDATE OR DELETE ON org_lock_policies FOR EACH ROW EXECUTE FUNCTION jarvis_org_lock_policies_append_only();
CREATE TRIGGER org_lock_policies_no_truncate BEFORE TRUNCATE ON org_lock_policies FOR EACH STATEMENT EXECUTE FUNCTION jarvis_org_lock_policies_append_only();

-- Innsettingsvakt: versjonen MÅ være forrige + 1 (monoton, hullfri teller); tidspunktet settes av databasen.
CREATE FUNCTION jarvis_org_lock_policies_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  latest integer;
BEGIN
  SELECT COALESCE(max(p.version), 0) INTO latest FROM org_lock_policies p WHERE p.tenant_id = NEW.tenant_id;
  IF NEW.version IS DISTINCT FROM latest + 1 THEN
    RAISE EXCEPTION 'org_lock_policy_version_not_next: % (siste er %)', NEW.version, latest USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER org_lock_policies_insert_guard BEFORE INSERT ON org_lock_policies FOR EACH ROW EXECUTE FUNCTION jarvis_org_lock_policies_insert_guard();

-- 3. Prompt-ledgeren (append-only).
-- jarvis-class: approval_prompt_events ORG_OWNED
CREATE TABLE approval_prompt_events (
  tenant_id           text        NOT NULL REFERENCES tenants (tenant_id),
  event_id            text        NOT NULL,
  -- Grupperer hendelsene til ÉT prompt (`issued` og dets utfall).
  prompt_id           text        NOT NULL,
  kind                text        NOT NULL,
  path                text        NOT NULL,
  -- Opake person-id-er (ingen FK mot `people`: raden er sporingsbevis og skal ikke blokkere sletting av en person).
  approver_person_id  text        NOT NULL,
  requester_person_id text        NOT NULL,
  tool_id             text        NOT NULL,
  action              text        NOT NULL,
  -- SHA-256 (hex) av parametrene (samme hash godkjenningene binder): ALDRI parametrene, beløp eller mottakere.
  parameters_hash     text        NOT NULL,
  confirmation_id     text,
  expires_at          timestamptz,
  reason_code         text,
  at                  timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT approval_prompt_events_event_ck CHECK (event_id ~ '^ape-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT approval_prompt_events_prompt_ck CHECK (prompt_id ~ '^prm-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT approval_prompt_events_kind_ck CHECK (kind IN ('issued', 'approved', 'rejected', 'expired', 'superseded', 'rate_limited', 'suppressed')),
  CONSTRAINT approval_prompt_events_path_ck CHECK (path IN ('agent', 'human')),
  CONSTRAINT approval_prompt_events_persons_ck CHECK (char_length(approver_person_id) BETWEEN 1 AND 256 AND char_length(requester_person_id) BETWEEN 1 AND 256),
  -- Verktøy-id-er kan ha bindestrek (`data-erasure`, `home-assistant`); handlinger kan ha punktum. Positivt mønster uten mellomrom: kun en identifikator, aldri fritekst.
  CONSTRAINT approval_prompt_events_tool_ck CHECK (tool_id ~ '^[a-z][a-z0-9_-]{0,63}$' AND action ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  CONSTRAINT approval_prompt_events_hash_ck CHECK (parameters_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT approval_prompt_events_confirmation_ck CHECK (confirmation_id IS NULL OR confirmation_id ~ '^conf-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT approval_prompt_events_expiry_ck CHECK ((kind = 'issued') = (expires_at IS NOT NULL)),
  CONSTRAINT approval_prompt_events_reason_ck CHECK (reason_code IS NULL OR reason_code ~ '^[a-z][a-z0-9_]{1,60}$')
);
-- Ratevinduet (per godkjenner, nyeste først) og nedkjølingen (per tenant, godkjenner, verktøy og handling; BEVISST uavhengig av parameter-hash: en endret irrelevant parameter gir ikke en ny nedkjøling, fiks-runde 1 B-M3).
CREATE INDEX approval_prompt_events_approver_idx ON approval_prompt_events (tenant_id, approver_person_id, at DESC);
CREATE INDEX approval_prompt_events_key_idx ON approval_prompt_events (tenant_id, approver_person_id, tool_id, action, at DESC);
CREATE INDEX approval_prompt_events_prompt_idx ON approval_prompt_events (tenant_id, prompt_id);

ALTER TABLE approval_prompt_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_prompt_events FORCE ROW LEVEL SECURITY;
CREATE POLICY approval_prompt_events_tenant ON approval_prompt_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
GRANT SELECT, INSERT ON approval_prompt_events TO jarvis_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON approval_prompt_events FROM jarvis_app;

CREATE FUNCTION jarvis_approval_prompt_events_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER approval_prompt_events_append_only BEFORE UPDATE OR DELETE ON approval_prompt_events FOR EACH ROW EXECUTE FUNCTION jarvis_approval_prompt_events_append_only();
CREATE TRIGGER approval_prompt_events_no_truncate BEFORE TRUNCATE ON approval_prompt_events FOR EACH STATEMENT EXECUTE FUNCTION jarvis_approval_prompt_events_append_only();

-- Tidspunktet settes av databasen (en klient kan aldri bakdatere et prompt forbi ratevinduet eller nedkjølingen).
CREATE FUNCTION jarvis_approval_prompt_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER approval_prompt_events_insert_guard BEFORE INSERT ON approval_prompt_events FOR EACH ROW EXECUTE FUNCTION jarvis_approval_prompt_events_insert_guard();
