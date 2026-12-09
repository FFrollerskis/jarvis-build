-- WP-MC7 (HF3 MC-7, D-497): AUTHORITY-POLICYER. EXPAND-ONLY og append-only (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data). Flagget `JARVIS_MC_AUTHORITY_V2` (off/observe/enforce) styrer hva KODEN gjør med
-- tabellen; databasevaktene under gjelder alltid.
--
-- HVA: `authority_policies` er tenantens authority-policy (hvilke roller som kan utføre klasse B/C, hvem som kan godkjenne klasse D, terskler, device-krav, kryss-enhet-utvidelse) som VERSJONERTE, uforanderlige rader: en endring er en NY rad med
-- versjon = forrige + 1 (aldri UPDATE), så `policy_version` er en monoton teller pr tenant (1..2147483647) som en godkjenning (approval v2) og et grant (MC-3) kan bindes til. «Gjeldende» policy er raden med høyest versjon. Innholdet (`policy`) er
-- et lukket, strengt format (`AuthorityPolicySchema` i contracts, `policy_format` 1) og `policy_digest` er SHA-256 av den kanoniske teksten: koden kontrollerer den ved HVER lesing (en rad som er rørt utenom tjenesten er uleselig = fail closed).
-- D-64: authority-policyer er JARVIS_CANONICAL (Jarvis eier policy, tilstand og håndheving); ingen leverandør, ingen SDK.
--
-- Klassifisering (MC8a): ORG_OWNED (tenant-eid, RLS FORCE med WITH CHECK). Rettigheter (minste privilegium): runtime-rollen har KUN SELECT. Seeding (versjon 1) og publisering (versjon 2 og senere) er en admin-/CLI-handling (migrate-tjenesten,
-- `ops/nas/authority-policy.sh`), så en kompromittert runtime hverken kan opprette, endre eller slette en policy: rotten for autoritet skrives aldri av den svakeste rollen (fiks-runde 1, A-F2: første utgave lot runtime seede versjon 1 med vilkårlig innhold, uten at noen
-- produksjonskode brukte rettigheten). Skal runtime seede senere, er det en egen pakke med en funksjon som kjører med eierens rettigheter og setter inn KUN de to malene som literaler, aldri en INSERT-rettighet (DEFERRED, se runbook). Historikken kan aldri endres eller
-- slettes, heller ikke av admin uten å avslå triggeren eksplisitt.
-- Rolleordforrådet (de ni rollene fra MC-2) er lukket også her: en rolle i en autoritetsliste MÅ være en kjent rolle, og kun-lese-rollen (`viewer_auditor`) kan aldri stå i en autoritetsliste (den kan aldri godkjenne eller utføre klasse B+).
-- Ingen SECURITY DEFINER; HVER ny triggerfunksjon har `SET search_path = pg_catalog, public, pg_temp` i sin EGEN definisjon (WP-SHADOW1).
--
-- Rollback: forover-only (migratoren har ingen ned-migrasjoner). Tabellen kan stå urørt: eldre kode ignorerer den, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC7_AUTHORITY_V2.md.

-- jarvis-class: authority_policies ORG_OWNED
CREATE TABLE authority_policies (
  tenant_id     text        NOT NULL REFERENCES tenants (tenant_id),
  version       integer     NOT NULL,
  policy        jsonb       NOT NULL,
  policy_digest text        NOT NULL,
  -- `person:<id>` (eier-handling) eller `system:<kilde>` (seeding/provisjonering); aldri fritekst.
  created_by    text        NOT NULL,
  -- Begrunnelsen (skannet for hemmeligheter før lagring, `clipRedacted`); aldri innholdet i selve policyen.
  reason        text        NOT NULL,
  supersedes    integer,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, version),
  CONSTRAINT authority_policies_version_ck CHECK (version >= 1),
  CONSTRAINT authority_policies_supersedes_ck CHECK (((version = 1) = (supersedes IS NULL)) AND (supersedes IS NULL OR supersedes = version - 1)),
  -- Formatet er strengt og lukket (`AuthorityPolicySchema`); databasen kontrollerer kun rammen (type, versjon, størrelse, og at klasse B/C/D-reglene finnes som objekter). jsonb-teksten er ca. 20 % lengre enn den kanoniske (16384 byte), så taket her har rom.
  -- NULL-sikker: en CHECK består også når uttrykket er NULL, og `jsonb_typeof(NULL)`/`NULL = '1'` er NULL for en manglende nøkkel, så hvert ledd er pakket i `COALESCE(<ledd>, false)` (en manglende nøkkel er FALSE, aldri NULL). Uten det passerte `{}`,
  -- `{"policy_format":1}` og `{"policy_format":1,"classes":{}}` (fiks-runde 1, A-F2). `policy_format` sammenlignes som jsonb (tallet 1, aldri strengen "1").
  CONSTRAINT authority_policies_policy_ck CHECK (
    COALESCE(jsonb_typeof(policy) = 'object', false)
    AND COALESCE(policy -> 'policy_format' = '1'::jsonb, false)
    AND COALESCE(jsonb_typeof(policy -> 'classes') = 'object', false)
    AND COALESCE(jsonb_typeof(policy #> '{classes,B}') = 'object', false)
    AND COALESCE(jsonb_typeof(policy #> '{classes,C}') = 'object', false)
    AND COALESCE(jsonb_typeof(policy #> '{classes,D}') = 'object', false)
    AND COALESCE(jsonb_typeof(policy -> 'approval') = 'object', false)
    AND COALESCE(jsonb_typeof(policy -> 'thresholds') = 'array', false)
    AND COALESCE(jsonb_typeof(policy -> 'cross_entity') = 'object', false)
    AND COALESCE(octet_length(policy::text) <= 32768, false)),
  CONSTRAINT authority_policies_digest_ck CHECK (policy_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT authority_policies_created_by_ck CHECK (created_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$'),
  CONSTRAINT authority_policies_reason_ck CHECK (char_length(reason) BETWEEN 1 AND 500)
);
-- Ingen egen indeks: primærnøkkelen (tenant_id, version) dekker «siste versjon for en tenant» (`ORDER BY version DESC LIMIT 1`; fiks-runde 1 fjernet en redundant indeks siden migrasjonen ikke er flettet).

ALTER TABLE authority_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE authority_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY authority_policies_tenant ON authority_policies
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime-rollen: KUN lesing. Aldri INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER (seeding og publisering er admin-/CLI-handlinger). REVOKE er eksplisitt (og en no-op i dag) så en senere standardrettighet for tabeller aldri gir runtime skriverett uten at en migrasjon sier det.
GRANT SELECT ON authority_policies TO jarvis_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON authority_policies FROM jarvis_app;

-- Historikken kan aldri endres eller slettes, heller ikke av admin eller en superbruker uten å avslå triggeren eksplisitt.
CREATE FUNCTION jarvis_authority_policies_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER authority_policies_append_only
  BEFORE UPDATE OR DELETE ON authority_policies
  FOR EACH ROW EXECUTE FUNCTION jarvis_authority_policies_append_only();
CREATE TRIGGER authority_policies_no_truncate
  BEFORE TRUNCATE ON authority_policies
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_authority_policies_append_only();

-- Innsettingsvakt (alle roller som kan sette inn): (1) versjonen MÅ være forrige + 1 (en monoton, hullfri teller; to samtidige innsettinger av samme versjon: primærnøkkelen lar kun den ene vinne); (2) hver rolle i en autoritetsliste (klasse B/C,
-- godkjennere, terskler) MÅ være en kjent rolle UTEN kun-lese-rollen (og være en streng); (3) tidspunktet settes av databasen. Runtime-rollen har ingen INSERT-rettighet (GRANT over), så vakten gjelder admin-banen (migrate-tjenesten, CLI, restore).
CREATE FUNCTION jarvis_authority_policies_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  latest   integer;
  bad_role text;
BEGIN
  SELECT COALESCE(max(p.version), 0) INTO latest FROM authority_policies p WHERE p.tenant_id = NEW.tenant_id;
  IF NEW.version IS DISTINCT FROM latest + 1 THEN
    RAISE EXCEPTION 'authority_policy_version_not_next: % (siste er %)', NEW.version, latest USING ERRCODE = '23514';
  END IF;
  -- jsonb_path_query i lax-modus: en feilformet form gir ingen treff her (CHECK-ene avviser formen), og alt som finnes MÅ være en kjent, autoritetsberettiget rolle.
  SELECT roles.r #>> '{}' INTO bad_role
    FROM (
      SELECT jsonb_path_query(NEW.policy, '$.classes.B.roles[*]') AS r
      UNION ALL SELECT jsonb_path_query(NEW.policy, '$.classes.C.roles[*]')
      UNION ALL SELECT jsonb_path_query(NEW.policy, '$.approval.approver_roles[*]')
      UNION ALL SELECT jsonb_path_query(NEW.policy, '$.thresholds[*].approver_roles[*]')
    ) roles
   WHERE jsonb_typeof(roles.r) IS DISTINCT FROM 'string'
      OR (roles.r #>> '{}') <> ALL (ARRAY['owner', 'system', 'admin', 'finance', 'marketing', 'developer', 'support', 'operator']::text[])
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'authority_policy_role_invalid' USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER authority_policies_insert_guard
  BEFORE INSERT ON authority_policies
  FOR EACH ROW EXECUTE FUNCTION jarvis_authority_policies_insert_guard();
