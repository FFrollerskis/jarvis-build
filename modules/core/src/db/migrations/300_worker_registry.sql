-- WP-H3 (HF1-rest, Q-64 pkt 8): ÉN felles worker-register og en liten måletabell for permanent-ukjente (tilgjengelighet, ledig disk, skanner-/skyskjerm-tellere).
--
-- HVORFOR: kontrollsentrene sa ærlig at «det finnes ingen worker-hjerteslag» (Agent) og at tilgjengelighet i prosent, ledig diskplass og skanner-/skyskjerm-tellere er IKKE målt (Drift, Sikkerhet). Denne migrasjonen gir
-- de to tabellene som gjør dem målbare uten ny ekstern avhengighet. Registeret er bygget for å UTVIDES (HF5 JX1b): `role` er et formatsjekket navn (ikke en enum), `capabilities` er en liste (tom nå), og
-- `contract_version` sier hvilken form raden har.
--
-- KLASSIFISERING (MC-8a): begge tabellene er ORG_OWNED. Briefen kalte registeret en «tenant-uavhengig plattformtabell», men det lar seg ikke gjøre for en tabell RUNTIME skriver til: PLATFORM-tabeller er utilgjengelige for
-- `jarvis_app` (oppstartsvakten `guardTenantRuntimeFromPlatform` og skjemalinten feller det), og GLOBAL er skrivebeskyttet for runtime. Derfor skrives en rad per eier-tenant (`ownerTenants`, normalt en), under samme RLS-regler som
-- alt annet runtime skriver. Sentrene leser kun identitetens egen tenant. Avviket fra briefen er dokumentert i runbooken (docs/runbooks/WPH3_MEMORY_CENTER.md).
--
-- PERSONVERN: ingen persondata og ingen fritekst. worker_id er en prosess-id (`worker-<hex>`/`api-<hex>`), build et kort bygg-/commit-merke, status og rolle er lukkede formater, `detail` er et begrenset JSON-objekt (maks 4 KB;
-- kun diskmålinger med etikett og tall). Tabellene er driftstilstand og dekkes derfor ikke av erasure-planene (OPERATIONAL i d395-dekningsvakten); radene ryddes av registeret selv (7/8 dager).
--
-- Forover-only (migratoren har ingen ned-migrasjoner). Tabellene er tomme til en prosess starter med JARVIS_WORKER_REGISTRY=on (DORMANT/AV som standard); en tilbakerulling av koden lar dem stå urørt.

-- jarvis-class: worker_registry ORG_OWNED
-- jarvis-class: worker_measurements ORG_OWNED

CREATE TABLE worker_registry (
  tenant_id        text        NOT NULL REFERENCES tenants (tenant_id),
  worker_id        text        NOT NULL,
  role             text        NOT NULL,
  build            text        NOT NULL DEFAULT 'unknown',
  contract_version integer     NOT NULL DEFAULT 1,
  capabilities     jsonb       NOT NULL DEFAULT '[]'::jsonb,
  -- Hva prosessen SELV melder (starting/running/stopping). Den AVLEDEDE helsen (ok/degraded/stale/gone/stopped) beregnes av leseren fra `last_seen_at` og fristene; den lagres aldri.
  status           text        NOT NULL,
  interval_ms      integer     NOT NULL,
  started_at       timestamptz NOT NULL,
  last_seen_at     timestamptz NOT NULL,
  beats            bigint      NOT NULL DEFAULT 1,
  detail           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, worker_id),
  CONSTRAINT worker_registry_worker_id_ck CHECK (worker_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$'),
  CONSTRAINT worker_registry_role_ck CHECK (role ~ '^[a-z][a-z0-9_-]{0,31}$'),
  CONSTRAINT worker_registry_build_ck CHECK (build ~ '^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,63}$'),
  CONSTRAINT worker_registry_contract_ck CHECK (contract_version >= 1),
  CONSTRAINT worker_registry_capabilities_ck CHECK (
    jsonb_typeof(capabilities) = 'array'
    AND jsonb_array_length(capabilities) <= 32
    AND NOT jsonb_path_exists(capabilities, '$[*] ? (@.type() != "string")')
  ),
  CONSTRAINT worker_registry_status_ck CHECK (status IN ('starting', 'running', 'stopping')),
  CONSTRAINT worker_registry_interval_ck CHECK (interval_ms BETWEEN 1000 AND 120000),
  CONSTRAINT worker_registry_beats_ck CHECK (beats >= 1),
  CONSTRAINT worker_registry_detail_ck CHECK (jsonb_typeof(detail) = 'object' AND octet_length(detail::text) <= 4096)
);

ALTER TABLE worker_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE worker_registry FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_registry_tenant ON worker_registry
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

-- DELETE: registeret rydder egne gamle rader (en ny prosess får en ny worker_id ved hver oppstart). Aldri TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON worker_registry TO jarvis_app;

CREATE TABLE worker_measurements (
  tenant_id    text        NOT NULL REFERENCES tenants (tenant_id),
  -- 'beat' (antall hjerteslag per 5-minutters bucket: grunnlaget for tilgjengelighet i prosent) og de additive prosess-tellerne 'secret_scan_redactions' og 'cloud_screen_withheld' (per time).
  kind         text        NOT NULL,
  role         text        NOT NULL,
  bucket_start timestamptz NOT NULL,
  value        bigint      NOT NULL,
  PRIMARY KEY (tenant_id, kind, role, bucket_start),
  CONSTRAINT worker_measurements_kind_ck CHECK (kind ~ '^[a-z][a-z0-9_]{0,47}$'),
  CONSTRAINT worker_measurements_role_ck CHECK (role ~ '^[a-z][a-z0-9_-]{0,31}$'),
  CONSTRAINT worker_measurements_value_ck CHECK (value >= 0)
);

ALTER TABLE worker_measurements ENABLE ROW LEVEL SECURITY;
ALTER TABLE worker_measurements FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_measurements_tenant ON worker_measurements
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON worker_measurements TO jarvis_app;
