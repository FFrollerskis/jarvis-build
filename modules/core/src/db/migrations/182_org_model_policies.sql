-- WP-MC6b (HF3 §7.3, D-497): ORGANISASJONENS MODELLPOLICY (tillat/nekt leverandør og dataklassetak). EXPAND-ONLY. Flagget `JARVIS_MC_AI_EGRESS` styrer hva KODEN gjør med tabellen; databasevaktene under gjelder alltid.
--
-- HVA: `org_model_policies` er en APPEND-ONLY historikk med ett fortløpende `policy_version` per tenant. Gjeldende rad for en leverandør er den nyeste raden for akkurat den leverandøren; finnes ingen, gjelder den nyeste `*`-raden. En rad endres eller slettes aldri
-- (heller ikke av admin). INGEN hemmelighet eller fritekst: kun lukkede koder og en aktørreferanse; kilde og task/session-id følger med (regel 4).
--
-- Klassifisering (MC8a): ORG_OWNED (tenant-eid, RLS FORCE med WITH CHECK). Rettigheter (minste privilegium): runtime-rollen kan LESE og kan legge til rader som GJØR POLICYEN STRENGERE (kun `deny`, fra eierruten med step-up) - databasen håndhever det selv.
-- Å ÅPNE (allow, dataklassetak) er en admin-/CLI-handling (`ops/nas/ai-egress.sh`). Aldri UPDATE/DELETE/TRUNCATE. Ingen SECURITY DEFINER; `SET search_path` i hver funksjon (WP-SHADOW1).
--
-- Rollback: forover-only. Tabellen kan stå urørt: eldre kode ignorerer den, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC6B_AI_EGRESS.md.

-- jarvis-class: org_model_policies ORG_OWNED
CREATE TABLE org_model_policies (
  tenant_id       text        NOT NULL REFERENCES tenants (tenant_id),
  policy_version  integer     NOT NULL,
  -- En leverandør-id, eller `*` (standard for alle leverandører uten egen rad).
  provider_id     text        NOT NULL,
  decision        text        NOT NULL,
  -- Høyeste dataklasse organisasjonen tillater til leverandøren (NULL = leverandørens registertak gjelder). Aldri S3.
  max_data_class  text,
  reason_code     text        NOT NULL,
  changed_by      text        NOT NULL,
  source          text        NOT NULL,
  session_id      text,
  task_id         text,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, policy_version),
  CONSTRAINT org_model_policies_version_ck CHECK (policy_version >= 1),
  CONSTRAINT org_model_policies_provider_ck CHECK (provider_id = '*' OR provider_id ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT org_model_policies_decision_ck CHECK (decision IN ('allow', 'deny')),
  CONSTRAINT org_model_policies_class_ck CHECK (max_data_class IS NULL OR max_data_class IN ('S0', 'S1', 'S2')),
  -- En nektrad har ikke noe tak (den nekter alt).
  CONSTRAINT org_model_policies_deny_class_ck CHECK (decision = 'allow' OR max_data_class IS NULL),
  CONSTRAINT org_model_policies_reason_ck CHECK (reason_code IN ('owner_decision', 'provider_changed', 'terms_changed', 'data_class_changed', 'incident')),
  CONSTRAINT org_model_policies_changed_by_ck CHECK (changed_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT org_model_policies_source_ck CHECK (source IN ('owner_route', 'owner_cli')),
  CONSTRAINT org_model_policies_session_ck CHECK (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  CONSTRAINT org_model_policies_task_ck CHECK (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
CREATE INDEX org_model_policies_tenant_provider_idx ON org_model_policies (tenant_id, provider_id, policy_version);

ALTER TABLE org_model_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_model_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY org_model_policies_tenant ON org_model_policies
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Drift-vern: ALT fjernes fra PUBLIC og fra appens/definer-rollene FØR rettighetene gis.
REVOKE ALL ON TABLE org_model_policies FROM PUBLIC;
REVOKE ALL ON TABLE org_model_policies FROM jarvis_app, jarvis_definer;
GRANT SELECT, INSERT ON org_model_policies TO jarvis_app;

-- Innsettingsvakt: (1) fortløpende versjon per tenant; (2) en ikke-admin (runtime-rollen) kan KUN legge til `deny` fra eierruten - aldri åpne; (3) tidsstempelet settes av databasen.
CREATE FUNCTION jarvis_org_model_policies_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  latest   integer;
  is_admin boolean;
BEGIN
  is_admin := COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false);
  IF NOT is_admin AND (NEW.decision IS DISTINCT FROM 'deny' OR NEW.source IS DISTINCT FROM 'owner_route' OR NEW.changed_by NOT LIKE 'person:%') THEN
    RAISE EXCEPTION 'org_model_policy_open_requires_admin: %', NEW.tenant_id USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(max(p.policy_version), 0) INTO latest FROM org_model_policies p WHERE p.tenant_id = NEW.tenant_id;
  IF NEW.policy_version <> latest + 1 THEN
    RAISE EXCEPTION 'org_model_policy_version_not_next: %', NEW.tenant_id USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER org_model_policies_insert_guard
  BEFORE INSERT ON org_model_policies
  FOR EACH ROW EXECUTE FUNCTION jarvis_org_model_policies_insert_guard();

-- Historikken kan aldri endres eller slettes, heller ikke av admin (ENABLE ALWAYS: gjelder også under `session_replication_role = replica`).
CREATE FUNCTION jarvis_org_model_policies_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER org_model_policies_append_only
  BEFORE UPDATE OR DELETE ON org_model_policies
  FOR EACH ROW EXECUTE FUNCTION jarvis_org_model_policies_append_only();
CREATE TRIGGER org_model_policies_no_truncate
  BEFORE TRUNCATE ON org_model_policies
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_org_model_policies_append_only();
ALTER TABLE org_model_policies ENABLE ALWAYS TRIGGER org_model_policies_append_only;
ALTER TABLE org_model_policies ENABLE ALWAYS TRIGGER org_model_policies_no_truncate;
