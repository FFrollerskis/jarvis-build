-- WP-MC13b (HF3 MC-13, TA1-TA3): MANIPULASJONSSIKKER REVISJONSLOGG: hash-kjede, sjekkpunkter og genesis for `audit_events`. EXPAND-ONLY (forover-only; ingen eksisterende data endres eller slettes). D-64: kjede, verifisering og policy
-- er JARVIS_CANONICAL; signering og ekstern lagring er adaptere uten valgt leverandør (DVALE). Kjeden bygges ALLTID av databasen, også når `JARVIS_MC_AUDIT_CHAIN=off`: flagget styrer kun jobber og varsling i worker.
--
-- UTFORMING
--   * Kjeden ligger i en EGEN 1:1-tabell (`audit_event_chain`), ikke som kolonner på `audit_events`. `audit_events` er append-only (UPDATE forbudt), så kolonner måtte fylles ved INSERT, og da måtte kjedelåsen holdes fra innsettingen til
--     COMMIT: hele skrivetransaksjoner (flere skriver revisjon og arbeider videre) ville serialiseres og kunne vranglåses mot radlåser.
--   * Kjederaden skrives av en UTSATT constraint-trigger (`DEFERRABLE INITIALLY DEFERRED`): den løper ved COMMIT, i innsettingsrekkefølge, og advisory-låsen pr. tenant holdes bare gjennom commit-fasen. Feiler kjedeskrivingen,
--     feiler COMMIT (fail closed: ingen handling blir stående uten sin revisjonsrad i kjeden).
--   * Sekvens, forrige hash og hash regnes i DATABASEN av en BEFORE INSERT-trigger på kjedetabellen, uansett hvem som setter inn: appen kan ikke velge dem.
--   * Scope = (tenant, domene) der domene er `tenant`, `platform` eller `security` (utledet av `type`). Hvert scope har sin egen sekvens fra 1 og egen hash-kjede.
--   * `audit_chain_genesis` fryser hvor kjeden starter pr. tenant: rader med `audit_id` <= `legacy_max_audit_id` er eldre enn kjeden (PARTIAL: de er ikke beskyttet av den).
--
-- AVGRENSNING (NOT VERIFIED): hash-kjeden viser endring, fjerning og omrokkering i historikken under hodet. En databaseadministrator kan slå av triggerne og regne om HELE kjeden (og klippe halen); bare eksterne, signerte
-- sjekkpunkter utenfor databasen beviser noe mot det (se `audit_checkpoints` og runbooken).
--
-- TIL NESTE MIGRASJON: en migrasjon som setter inn i `audit_events` og ETTERPÅ gjør `ALTER TABLE audit_events` i samme fil feiler («pending trigger events») på grunn av den utsatte triggeren; sett inn SIST.
-- Ny kolonne på `audit_events` er IKKE med i hashen før hash-formelen får ny versjon (kolonnevakt-testen feller en glemt kolonne).

-- Genesis regnes av ALLE eksisterende rader. Under RLS (en eier uten BYPASSRLS, FORCE ROW LEVEL SECURITY) ville SELECT-en se NULL rader og gi en tom genesis: alle gamle rader ville da se ukjedede ut. Feil heller her.
DO $genesis_guard$
BEGIN
  IF row_security_active('public.audit_events') THEN
    RAISE EXCEPTION 'audit_chain_genesis_requires_rls_bypass: migrasjon 180 må kjøres av en rolle som ser alle revisjonsrader (superbruker eller BYPASSRLS)';
  END IF;
END
$genesis_guard$;

-- jarvis-class: audit_event_chain ORG_OWNED
CREATE TABLE audit_event_chain (
  audit_id      bigint PRIMARY KEY,
  tenant_id     text NOT NULL,
  audit_domain  text NOT NULL CONSTRAINT audit_event_chain_domain_ck CHECK (audit_domain IN ('tenant', 'platform', 'security')),
  chain_seq     bigint NOT NULL CONSTRAINT audit_event_chain_seq_ck CHECK (chain_seq >= 1),
  prev_hash     text NOT NULL CONSTRAINT audit_event_chain_prev_hash_ck CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  event_hash    text NOT NULL CONSTRAINT audit_event_chain_event_hash_ck CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  chained_at    timestamptz NOT NULL,
  CONSTRAINT audit_event_chain_scope_seq_uq UNIQUE (tenant_id, audit_domain, chain_seq)
);

-- jarvis-class: audit_checkpoints ORG_OWNED
CREATE TABLE audit_checkpoints (
  tenant_id           text NOT NULL,
  audit_domain        text NOT NULL CONSTRAINT audit_checkpoints_domain_ck CHECK (audit_domain IN ('tenant', 'platform', 'security')),
  from_seq            bigint NOT NULL CONSTRAINT audit_checkpoints_from_ck CHECK (from_seq >= 1),
  to_seq              bigint NOT NULL,
  root_hash           text NOT NULL CONSTRAINT audit_checkpoints_root_ck CHECK (root_hash ~ '^[0-9a-f]{64}$'),
  genesis_legacy_max  bigint NOT NULL CONSTRAINT audit_checkpoints_genesis_ck CHECK (genesis_legacy_max >= 0),
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Signaturfeltene er tomme til en ekstern signerer er valgt (eierbeslutning); alle tre eller ingen.
  signer_id           text CONSTRAINT audit_checkpoints_signer_ck CHECK (signer_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$'),
  signature_alg       text CONSTRAINT audit_checkpoints_alg_ck CHECK (signature_alg ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$'),
  signature           text CONSTRAINT audit_checkpoints_signature_ck CHECK (length(signature) BETWEEN 1 AND 4000),
  PRIMARY KEY (tenant_id, audit_domain, to_seq),
  CONSTRAINT audit_checkpoints_range_ck CHECK (to_seq >= from_seq),
  CONSTRAINT audit_checkpoints_signature_set_ck CHECK ((signer_id IS NULL) = (signature_alg IS NULL) AND (signer_id IS NULL) = (signature IS NULL))
);

-- jarvis-class: audit_chain_genesis ORG_OWNED
CREATE TABLE audit_chain_genesis (
  tenant_id             text PRIMARY KEY,
  legacy_max_audit_id   bigint NOT NULL CONSTRAINT audit_chain_genesis_max_ck CHECK (legacy_max_audit_id >= 0),
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  source                text NOT NULL CONSTRAINT audit_chain_genesis_source_ck CHECK (source IN ('migration', 'restore'))
);

-- Domene av hendelsestype (brukes kun når en rad kjedes; den lagrede verdien inngår i hashen, så en senere endring av reglene rører ikke gamle kjeder).
CREATE FUNCTION jarvis_audit_domain(p_type text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE
    WHEN p_type ~ '^(security\.|audit\.|recovery\.|recovery_contact\.|succession\.|break_glass\.|incident\.|owner_controls\.|company_lock\.|kill_switch\.|secret\.|device\.trust_|retrieval_isolation_violation$)' THEN 'security'
    WHEN p_type ~ '^(platform\.|deploy\.|backup\.|restore\.|idp\.|idp_link_|vault\.bootstrap|monitoring\.|ops\.|dns\.|system\.|self_modification\.|evolution\.)' THEN 'platform'
    ELSE 'tenant'
  END
$$;

-- Kanonisk feltkoding: lengde i UTF-8-byte, kolon, verdi (NULL = `-1:`). Utvetydig uansett innhold. TS-speil: `modules/core/src/audit-chain/hash.ts`.
CREATE FUNCTION jarvis_audit_chain_field(p_value text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN p_value IS NULL THEN '-1:' ELSE octet_length(convert_to(p_value, 'UTF8'))::text || ':' || p_value END
$$;

-- Tidspunktet som tekst (UTC, mikrosekunder), uavhengig av sesjonens TimeZone og DateStyle.
CREATE FUNCTION jarvis_audit_at_text(p_at timestamptz) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN isfinite(p_at) THEN to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE p_at::text END
$$;

-- Hash-formel v1: sha256 over versjonsmerket, forrige hash, sekvens, domene og ALLE kolonner i `audit_events`.
CREATE FUNCTION jarvis_audit_event_hash(p_prev text, p_seq bigint, p_domain text, r public.audit_events) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT encode(sha256(convert_to(
      'jarvis-audit-chain-v1'
      || jarvis_audit_chain_field(p_prev) || jarvis_audit_chain_field(p_seq::text) || jarvis_audit_chain_field(p_domain)
      || jarvis_audit_chain_field(r.audit_id::text) || jarvis_audit_chain_field(jarvis_audit_at_text(r.at)) || jarvis_audit_chain_field(r.tenant_id)
      || jarvis_audit_chain_field(r.person_id) || jarvis_audit_chain_field(r.session_id) || jarvis_audit_chain_field(r.device_id)
      || jarvis_audit_chain_field(r.type) || jarvis_audit_chain_field(r.decision) || jarvis_audit_chain_field(r.reason)
      || jarvis_audit_chain_field(r.tool_id) || jarvis_audit_chain_field(r.action) || jarvis_audit_chain_field(r.capability_class)
      || jarvis_audit_chain_field(r.payload::text) || jarvis_audit_chain_field(r.task_id) || jarvis_audit_chain_field(r.trace_id)
      || jarvis_audit_chain_field(r.actor_kind) || jarvis_audit_chain_field(r.process),
    'UTF8')), 'hex')
$$;

-- Neste kjederad for en eksisterende revisjonsrad. Tar advisory-låsen pr. TENANT (ikke pr. domene: en transaksjon med rader i flere domener tar da bare én lås pr. tenant, så to slike kan ikke vranglåse på domenerekkefølgen)
-- og leser hodet for scopet. `lock_timeout` hindrer at en glemt lås gir evig venting (COMMIT feiler da synlig). Under READ COMMITTED ser lesingen det forrige COMMIT-et etter at låsen er gitt.
CREATE FUNCTION jarvis_audit_chain_next(p_audit_id bigint, p_tenant text) RETURNS public.audit_event_chain
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '30s' AS $$
DECLARE
  ev public.audit_events;
  head_seq bigint;
  head_hash text;
  result public.audit_event_chain;
BEGIN
  SELECT e.* INTO ev FROM public.audit_events e WHERE e.audit_id = p_audit_id AND e.tenant_id = p_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit_chain_event_missing: %', p_audit_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  -- Rader fra før kjeden kan ikke kjedes i ettertid (det ville «vaske» en rad inn i historikken).
  IF p_audit_id <= coalesce((SELECT g.legacy_max_audit_id FROM public.audit_chain_genesis g WHERE g.tenant_id = p_tenant), 0) THEN
    RAISE EXCEPTION 'audit_chain_legacy_row: %', p_audit_id USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('jarvis_audit_chain:' || p_tenant, 0));
  result.audit_id := ev.audit_id;
  result.tenant_id := ev.tenant_id;
  result.audit_domain := public.jarvis_audit_domain(ev.type);
  SELECT c.chain_seq, c.event_hash INTO head_seq, head_hash FROM public.audit_event_chain c
   WHERE c.tenant_id = p_tenant AND c.audit_domain = result.audit_domain ORDER BY c.chain_seq DESC LIMIT 1;
  result.chain_seq := coalesce(head_seq, 0) + 1;
  result.prev_hash := coalesce(head_hash, repeat('0', 64));
  result.event_hash := public.jarvis_audit_event_hash(result.prev_hash, result.chain_seq, result.audit_domain, ev);
  result.chained_at := clock_timestamp();
  RETURN result;
END
$$;

-- Alle felt i en kjederad settes her: ingen innsetter (heller ikke runtime-rollen med egne verdier) kan velge sekvens eller hash.
CREATE FUNCTION jarvis_audit_chain_stamp() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW := public.jarvis_audit_chain_next(NEW.audit_id, NEW.tenant_id);
  RETURN NEW;
END
$$;
CREATE TRIGGER audit_event_chain_stamp_trg
  BEFORE INSERT ON audit_event_chain
  FOR EACH ROW EXECUTE FUNCTION jarvis_audit_chain_stamp();

-- Kjeder hver nye revisjonsrad ved COMMIT. Tenant-konteksten settes til radens tenant i utsatt tid (en transaksjon kan ha byttet tenant etter innsettingen) og tilbakestilles etterpå. Plassholderne under erstattes av
-- `audit_event_chain_stamp_trg`: ingen verdi herfra blir stående.
CREATE FUNCTION jarvis_audit_chain_enqueue() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  previous_tenant text := current_setting('jarvis.tenant_id', true);
BEGIN
  PERFORM set_config('jarvis.tenant_id', NEW.tenant_id, true);
  INSERT INTO public.audit_event_chain (audit_id, tenant_id, audit_domain, chain_seq, prev_hash, event_hash, chained_at)
  VALUES (NEW.audit_id, NEW.tenant_id, 'tenant', NEW.audit_id, repeat('0', 64), repeat('0', 64), clock_timestamp());
  PERFORM set_config('jarvis.tenant_id', coalesce(previous_tenant, ''), true);
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER audit_events_chain_trg
  AFTER INSERT ON audit_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION jarvis_audit_chain_enqueue();

-- Sjekkpunkt-vakten: sammenhengende rekkevidde pr. scope, rot = kjedehashen på `to_seq`, genesis = den lagrede verdien. Tidspunktet settes av databasen.
CREATE FUNCTION jarvis_audit_checkpoint_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  previous_to bigint;
  head_hash text;
  legacy bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('jarvis_audit_checkpoint:' || NEW.tenant_id || ':' || NEW.audit_domain, 0));
  SELECT max(c.to_seq) INTO previous_to FROM public.audit_checkpoints c WHERE c.tenant_id = NEW.tenant_id AND c.audit_domain = NEW.audit_domain;
  IF NEW.from_seq IS DISTINCT FROM coalesce(previous_to, 0) + 1 THEN
    RAISE EXCEPTION 'audit_checkpoint_range: from_seq må følge forrige sjekkpunkt' USING ERRCODE = 'check_violation';
  END IF;
  SELECT c.event_hash INTO head_hash FROM public.audit_event_chain c WHERE c.tenant_id = NEW.tenant_id AND c.audit_domain = NEW.audit_domain AND c.chain_seq = NEW.to_seq;
  IF head_hash IS NULL OR head_hash IS DISTINCT FROM NEW.root_hash THEN
    RAISE EXCEPTION 'audit_checkpoint_root: rot-hashen samsvarer ikke med kjeden' USING ERRCODE = 'check_violation';
  END IF;
  legacy := coalesce((SELECT g.legacy_max_audit_id FROM public.audit_chain_genesis g WHERE g.tenant_id = NEW.tenant_id), 0);
  IF NEW.genesis_legacy_max IS DISTINCT FROM legacy THEN
    RAISE EXCEPTION 'audit_checkpoint_genesis: genesis samsvarer ikke' USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER audit_checkpoints_guard_trg
  BEFORE INSERT ON audit_checkpoints
  FOR EACH ROW EXECUTE FUNCTION jarvis_audit_checkpoint_guard();

-- Append-only: kjede, sjekkpunkter og genesis kan verken endres, slettes eller tømmes, heller ikke av admin eller under `session_replication_role = replica` (ENABLE ALWAYS; DDL-en for å slå av en trigger er synlig i katalogen).
CREATE FUNCTION jarvis_audit_chain_forbid_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP;
END
$$;
CREATE TRIGGER audit_event_chain_no_update_delete BEFORE UPDATE OR DELETE ON audit_event_chain FOR EACH ROW EXECUTE FUNCTION jarvis_audit_chain_forbid_mutation();
CREATE TRIGGER audit_event_chain_no_truncate BEFORE TRUNCATE ON audit_event_chain FOR EACH STATEMENT EXECUTE FUNCTION jarvis_audit_chain_forbid_mutation();
CREATE TRIGGER audit_checkpoints_no_update_delete BEFORE UPDATE OR DELETE ON audit_checkpoints FOR EACH ROW EXECUTE FUNCTION jarvis_audit_chain_forbid_mutation();
CREATE TRIGGER audit_checkpoints_no_truncate BEFORE TRUNCATE ON audit_checkpoints FOR EACH STATEMENT EXECUTE FUNCTION jarvis_audit_chain_forbid_mutation();
CREATE TRIGGER audit_chain_genesis_no_update_delete BEFORE UPDATE OR DELETE ON audit_chain_genesis FOR EACH ROW EXECUTE FUNCTION jarvis_audit_chain_forbid_mutation();
CREATE TRIGGER audit_chain_genesis_no_truncate BEFORE TRUNCATE ON audit_chain_genesis FOR EACH STATEMENT EXECUTE FUNCTION jarvis_audit_chain_forbid_mutation();
-- `audit_events` selv: også tømming avvises, og vakten mot endring gjelder nå også under `session_replication_role = replica`.
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON audit_events FOR EACH STATEMENT EXECUTE FUNCTION jarvis_audit_chain_forbid_mutation();

ALTER TABLE audit_events ENABLE ALWAYS TRIGGER audit_events_append_only;
ALTER TABLE audit_events ENABLE ALWAYS TRIGGER audit_events_no_truncate;
ALTER TABLE audit_event_chain ENABLE ALWAYS TRIGGER audit_event_chain_no_update_delete;
ALTER TABLE audit_event_chain ENABLE ALWAYS TRIGGER audit_event_chain_no_truncate;
ALTER TABLE audit_checkpoints ENABLE ALWAYS TRIGGER audit_checkpoints_no_update_delete;
ALTER TABLE audit_checkpoints ENABLE ALWAYS TRIGGER audit_checkpoints_no_truncate;
ALTER TABLE audit_chain_genesis ENABLE ALWAYS TRIGGER audit_chain_genesis_no_update_delete;
ALTER TABLE audit_chain_genesis ENABLE ALWAYS TRIGGER audit_chain_genesis_no_truncate;

-- Genesis for gamle rader (under låsen som `CREATE TRIGGER` tok på `audit_events`, så ingen skriver kan smette inn mellom grensen og kjeden).
INSERT INTO audit_chain_genesis (tenant_id, legacy_max_audit_id, source)
SELECT tenant_id, max(audit_id), 'migration' FROM audit_events GROUP BY tenant_id;

-- Kun for gjenoppretting av en backup fra FØR kjeden (kjører som admin): setter genesis for tenanter som ikke har én eneste kjederad, slik at de gjenopprettede radene vises som «eldre enn kjeden» og ikke som manipulasjon.
CREATE FUNCTION jarvis_audit_chain_rebaseline() RETURNS bigint
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  added bigint;
BEGIN
  IF row_security_active('public.audit_events') THEN
    RAISE EXCEPTION 'audit_chain_genesis_requires_rls_bypass: kjøres av en rolle som ser alle revisjonsrader';
  END IF;
  INSERT INTO public.audit_chain_genesis (tenant_id, legacy_max_audit_id, source)
  SELECT e.tenant_id, max(e.audit_id), 'restore' FROM public.audit_events e
   WHERE NOT EXISTS (SELECT 1 FROM public.audit_event_chain c WHERE c.tenant_id = e.tenant_id)
   GROUP BY e.tenant_id
  ON CONFLICT (tenant_id) DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  RETURN added;
END
$$;
REVOKE ALL ON FUNCTION jarvis_audit_chain_rebaseline() FROM PUBLIC;

ALTER TABLE audit_event_chain ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_event_chain FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_event_chain_tenant ON audit_event_chain
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
ALTER TABLE audit_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_checkpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_checkpoints_tenant ON audit_checkpoints
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
ALTER TABLE audit_chain_genesis ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_chain_genesis FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_chain_genesis_tenant ON audit_chain_genesis
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

-- Runtime: lese og sette inn kjede og sjekkpunkter, kun lese genesis. Aldri UPDATE, DELETE, TRUNCATE, REFERENCES eller TRIGGER. Drift-vern (samme mønster som 174): ALT fjernes fra PUBLIC og app-/definer-rollene FØR de tillatte
-- rettighetene gis, så en tidligere `ALTER DEFAULT PRIVILEGES` aldri kan gi bredere tilgang (en no-op uten drift).
REVOKE ALL ON TABLE audit_event_chain, audit_checkpoints, audit_chain_genesis FROM PUBLIC;
REVOKE ALL ON TABLE audit_event_chain, audit_checkpoints, audit_chain_genesis FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT ON audit_event_chain TO jarvis_app;
GRANT SELECT, INSERT ON audit_checkpoints TO jarvis_app;
GRANT SELECT ON audit_chain_genesis TO jarvis_app;
