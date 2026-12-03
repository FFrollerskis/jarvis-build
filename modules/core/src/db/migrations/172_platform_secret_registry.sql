-- WP-MC5a (HF3 MC-5 del a, D-MC-33, D-MC-36, D-496/D-497): PLATFORM SECRET REGISTRY - kun METADATA om plattformens egne infrastruktur-credentials, en egen DB-rolle og risikobasert rotasjonspolicy.
-- DORMANT: ingenting leser eller skriver disse tabellene foer flagget JARVIS_PLATFORM_VAULT er PAA og en eier-startet plattform-prosess bruker rollen under. Flagg AV = ingen ny oppstartsatferd.
--
-- HVORFOR: plattformens credentials (vault-klient, Cloudflare/GCE/GitHub/Docker/Postgres-drift m.fl.) ligger i dag i SAMME vault-prosjekt/identitet som alt annet, og infra-verktoeyene er vanlige ToolDefinitions
-- i tenant-runtime. HF3 ss 5.2-5.4 krever et eget register og en egen leseidentitet slik at en tenant-worker aldri kan naa plattformens rot-credentials (D-MC-33), og risikobasert rotasjon (D-MC-36).
--
-- ISOLASJON (K2): alle tre tabellene er klassifisert PLATFORM (MC8a). `jarvis_app` (rollen ALLE tenant-tjenester kjoerer som, inkl. LOGIN-medlemmet `jarvis_runtime`) har INGEN tilgang - verken GRANT, kolonne-GRANT,
-- PUBLIC, DEFINER-funksjon eller rolle-arv - og tabellene har ingen RLS (som de eksisterende PLATFORM-tabellene; privilegier er isolasjonen, ikke policyer). Kun den NYE gruppe-rollen `jarvis_platform`
-- (NOLOGIN, NOSUPERUSER, NOBYPASSRLS, uten foreldre) har rettigheter, og kun de som trengs: INSERT/SELECT og UPDATE av muterbare kolonner (aldri DELETE/TRUNCATE; en oppfoering avvikles ved status `retired`).
-- Et LOGIN-medlem med eget passord opprettes IKKE her, men av `ensurePlatformRole` (migrate-tjenesten, kun med flagget PAA): api/worker faar aldri passordet.
--
-- INGEN HEMMELIGHETSVERDI-KOLONNE (K1): skjemaet har ingen bytea/json/jsonb og ingen ubegrenset fri tekst. HVER tekstkolonne har en CHECK: lukket mengde (miljoe, kategori, tjenester ...) eller smalt monster med
-- lengdegrense og tak paa ord-/segment-/radlengde (ingen identifikator kan baere en sammenhengende rad paa 25+ tegn; navn er maks 64 tegn; etikettene har ordtak 24), og tjenestelaget
-- (`modules/core/src/platform-secrets`) skanner i tillegg med den felles hemmelighetsskanneren og en formsjekk. Dette er BEGRENSET KAPASITET og forsvar i lag, ikke et bevis for at ingen verdi kan lagres: et kort,
-- tilfeldig ord eller en passfrase av korte ord kan teoretisk passere de frie etikettene og navnekolonnene (MAALT gjenstaaende kapasitet per felt, fiks-runde 2: vault_path ca. 190 tegn, purpose 154, display_name og aktoer-id 77, vault_key/legacy_ref 61, task/session 96, audit source/service 40; en kanonisk UUID er unntatt radtaket, 3 x 128 bit per revisjonsrad). Derfor er `secret_ref` (vault_path + vault_key) en PEKER,
-- og ingen kodevei skriver, leser eller logger en verdi.
--
-- Rotasjon (D-MC-36, plan ss 5.4): intervallene A 365 / B 180 / C 90 / D 30 dager ligger i en konfigurerbar tabell (`platform_rotation_policy`). TAKET per klasse er strukturelt (CHECK): policyen kan strammes,
-- aldri lempes over planens verdier. Klassen `special` (root/master/recovery) har ALDRI kalenderrotasjon (CHECK): provider-/runbook-spesifikk, to-person-review der det er mulig.
--
-- Expand/contract, append-only: kun nye tabeller + en ny rolle; ingen eksisterende objekt endres. Rollback: forover-only (migratoren har ingen ned-migrasjoner); tabellene kan staa urort ved tilbakerulling av koden
-- (ingen eldre kode kjenner dem), eller droppes manuelt av en administrator naar de er tomme.

-- jarvis-class: platform_rotation_policy PLATFORM
-- jarvis-class: platform_secret_registry PLATFORM

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jarvis_platform') THEN
    CREATE ROLE jarvis_platform NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  ELSE
    -- En eksisterende gruppe-rolle med dette navnet gjenhevdes som gruppe uten privilegier (fiks-runde 1, A-L5): attributtene staar ikke igjen fra en tidligere/ukjent opprettelse.
    ALTER ROLE jarvis_platform NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END
$$;

CREATE TABLE platform_rotation_policy (
  risk_class   text PRIMARY KEY CONSTRAINT platform_rotation_policy_class_ck CHECK (risk_class IN ('A', 'B', 'C', 'D')),
  max_age_days integer NOT NULL CONSTRAINT platform_rotation_policy_days_ck CHECK (max_age_days BETWEEN 1 AND 365),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   text NOT NULL CONSTRAINT platform_rotation_policy_updated_by_ck CHECK (updated_by ~ '^(person|system|service):[A-Za-z0-9_.-]{1,80}$' AND updated_by !~ '[A-Za-z0-9]{25,}'),
  -- Planens Day-1-maksimum (HF3 ss 5.4) er et STRUKTURELT tak: policyen kan stramme, aldri lempe.
  CONSTRAINT platform_rotation_policy_plan_ceiling CHECK (
    (risk_class = 'A' AND max_age_days <= 365) OR (risk_class = 'B' AND max_age_days <= 180) OR
    (risk_class = 'C' AND max_age_days <= 90) OR (risk_class = 'D' AND max_age_days <= 30))
);

INSERT INTO platform_rotation_policy (risk_class, max_age_days, updated_by) VALUES
  ('A', 365, 'system:migration-172'), ('B', 180, 'system:migration-172'), ('C', 90, 'system:migration-172'), ('D', 30, 'system:migration-172');

CREATE TABLE platform_secret_registry (
  -- Stabil identitet uten verdi: `<miljoe>.<slug>`; prefikset MA vaere miljoeet (en prod-oppfoering kan aldri bli en dev-oppfoering).
  platform_secret_id    text PRIMARY KEY
    CONSTRAINT platform_secret_registry_id_ck CHECK (platform_secret_id ~ '^(dev|staging|prod|recovery)\.[a-z][a-z0-9-]{1,62}$' AND platform_secret_id !~ '[a-z0-9]{21,}'),
  environment           text NOT NULL
    CONSTRAINT platform_secret_registry_environment_ck CHECK (environment IN ('dev', 'staging', 'prod', 'recovery')),
  category              text NOT NULL
    CONSTRAINT platform_secret_registry_category_ck CHECK (category IN ('identity', 'db', 'deploy', 'host', 'dns', 'backup', 'monitoring')),
  display_name          text NOT NULL
    CONSTRAINT platform_secret_registry_display_name_ck CHECK (display_name ~ '^[A-Za-z0-9æøåÆØÅ][A-Za-z0-9æøåÆØÅ .,()/_+-]{0,78}[A-Za-z0-9æøåÆØÅ)]$' AND display_name !~ '[^ ]{25,}'),
  purpose               text NOT NULL
    CONSTRAINT platform_secret_registry_purpose_ck CHECK (purpose ~ '^[A-Za-z0-9æøåÆØÅ][A-Za-z0-9æøåÆØÅ .,()/_+-]{0,158}[A-Za-z0-9æøåÆØÅ).]$' AND purpose !~ '[^ ]{25,}'),
  owner_role            text NOT NULL
    CONSTRAINT platform_secret_registry_owner_role_ck CHECK (owner_role IN ('platform_owner', 'platform_operator', 'recovery_custodian')),
  -- Hvor VERDIEN bor: `platform_vault` (peker under), eller `host_env`/`offline_escrow` for rot-hemmeligheter som ikke kan ligge i vaulten de beskytter (vault-hovednoekkel, DB-admin, vaultens egen identitet).
  storage               text NOT NULL
    CONSTRAINT platform_secret_registry_storage_ck CHECK (storage IN ('platform_vault', 'host_env', 'offline_escrow')),
  -- secret_ref (HF3 ss 5.3): PEKER til platform-vault. Aldri en verdi.
  vault_path            text
    CONSTRAINT platform_secret_registry_vault_path_ck CHECK (vault_path ~ '^/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}(/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63})*)?$' AND length(vault_path) <= 200 AND vault_path !~ '[A-Za-z0-9]{25,}'),
  vault_key             text
    CONSTRAINT platform_secret_registry_vault_key_ck CHECK (vault_key ~ '^[A-Z][A-Z0-9_]{2,63}$' AND vault_key !~ '[A-Z0-9]{17,}'),
  -- Hvor verdien bor FOER flytting (en referanse som navn, f.eks. en miljoevariabel) - aldri en verdi. `legacy_removed_at` = eieren har bekreftet at gamle kopier er fjernet.
  legacy_ref            text
    CONSTRAINT platform_secret_registry_legacy_ref_ck CHECK (legacy_ref ~ '^[A-Z][A-Z0-9_]{2,63}$' AND legacy_ref !~ '[A-Z0-9]{17,}'),
  legacy_removed_at     timestamptz,
  -- Eksakt tjeneste-allowlist (HF3 ss 5.3): et LUKKET tjenestevokabular (fiks-runde 1, A-F2; speilet av `PLATFORM_SERVICES` i koden, og en test sammenligner dem). Ingen tenant-runtime-tjeneste er med (D-MC-33),
  -- og et ukjent navn avvises: en ny tjeneste krever en ny migrasjon.
  allowed_services      text[] NOT NULL
    CONSTRAINT platform_secret_registry_services_ck CHECK (
      cardinality(allowed_services) BETWEEN 1 AND 6
      AND array_position(allowed_services, NULL) IS NULL
      AND allowed_services <@ ARRAY['platform-plane', 'migrate', 'deploy-pipeline', 'infisical', 'postgres', 'langfuse']::text[]),
  risk_class            text NOT NULL
    CONSTRAINT platform_secret_registry_risk_class_ck CHECK (risk_class IN ('A', 'B', 'C', 'D', 'special')),
  rotation_policy       text NOT NULL
    CONSTRAINT platform_secret_registry_rotation_policy_ck CHECK (rotation_policy IN ('max_age', 'event_driven', 'provider_specific', 'runbook_only')),
  -- Kan KUN stramme (strengeste regel gjelder): aldri over planens verdi for klassen.
  max_age_days_override integer,
  break_glass_policy    text NOT NULL
    CONSTRAINT platform_secret_registry_break_glass_ck CHECK (break_glass_policy IN ('none', 'two_person', 'offline_escrow', 'runbook')),
  status                text NOT NULL
    CONSTRAINT platform_secret_registry_status_ck CHECK (status IN ('active', 'not_migrated', 'rotation_due', 'retired')),
  rotation_due_reason   text
    CONSTRAINT platform_secret_registry_due_reason_enum_ck CHECK (rotation_due_reason IN ('max_age', 'leak_suspected', 'owner_change', 'offboarding', 'permission_change', 'incident', 'compromise_suspected', 'provider_notice', 'manual')),
  last_rotated_at       timestamptz,
  last_used_at          timestamptz,
  last_used_by_service  text
    CONSTRAINT platform_secret_registry_last_used_by_ck CHECK (last_used_by_service IN ('platform-plane', 'migrate', 'deploy-pipeline', 'infisical', 'postgres', 'langfuse')),
  retired_at            timestamptz,
  version               integer NOT NULL DEFAULT 1 CONSTRAINT platform_secret_registry_version_ck CHECK (version >= 1),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            text NOT NULL CONSTRAINT platform_secret_registry_created_by_ck CHECK (created_by ~ '^(person|system|service):[A-Za-z0-9_.-]{1,80}$' AND created_by !~ '[A-Za-z0-9]{25,}'),
  updated_by            text NOT NULL CONSTRAINT platform_secret_registry_updated_by_ck CHECK (updated_by ~ '^(person|system|service):[A-Za-z0-9_.-]{1,80}$' AND updated_by !~ '[A-Za-z0-9]{25,}'),
  CONSTRAINT platform_secret_registry_id_env_ck CHECK (split_part(platform_secret_id, '.', 1) = environment),
  CONSTRAINT platform_secret_registry_storage_refs_ck CHECK ((storage = 'platform_vault') = (vault_path IS NOT NULL AND vault_key IS NOT NULL) AND (vault_path IS NULL) = (vault_key IS NULL)),
  CONSTRAINT platform_secret_registry_legacy_removed_ck CHECK (legacy_removed_at IS NULL OR legacy_ref IS NOT NULL),
  -- special (root/master/recovery): ALDRI blind kalenderrotasjon (ss 5.4); en kalenderpolicy krever klasse A-D. DESIGNVALG (fiks-runde 1, A-L8, Q2): en klasse A-D-oppfoering KAN ha en ikke-kalender-policy
  -- (event_driven/provider_specific/runbook_only) for credentials som ikke kan roteres paa en kalender (f.eks. en socket-tilgang eller en leverandoer-styrt refresh-token); den har da ingen kalenderfrist, og det er
  -- synlig i `list`/`show` (teksten "ingen kalenderfrist") og laast i seed-testen (kun de navngitte oppfoeringene).
  CONSTRAINT platform_secret_registry_special_no_calendar_ck CHECK (risk_class <> 'special' OR rotation_policy <> 'max_age'),
  CONSTRAINT platform_secret_registry_override_ck CHECK (
    max_age_days_override IS NULL OR (
      rotation_policy = 'max_age' AND max_age_days_override >= 1 AND (
        (risk_class = 'A' AND max_age_days_override <= 365) OR (risk_class = 'B' AND max_age_days_override <= 180) OR
        (risk_class = 'C' AND max_age_days_override <= 90) OR (risk_class = 'D' AND max_age_days_override <= 30)))),
  CONSTRAINT platform_secret_registry_due_reason_ck CHECK ((status = 'rotation_due') = (rotation_due_reason IS NOT NULL)),
  -- En aktiv oppfoering har et kjent rotasjonsgrunnlag (ellers er foraldelse usynlig).
  CONSTRAINT platform_secret_registry_active_baseline_ck CHECK (status <> 'active' OR last_rotated_at IS NOT NULL),
  CONSTRAINT platform_secret_registry_retired_ck CHECK ((status = 'retired') = (retired_at IS NOT NULL)),
  CONSTRAINT platform_secret_registry_last_used_pair_ck CHECK ((last_used_at IS NULL) = (last_used_by_service IS NULL))
);
-- Ikke to LEVENDE oppfoeringer for samme vault-referanse i samme miljoe (NULL-er i host_env/offline_escrow-rader er ulike). En AVVIKLET oppfoering frigjoer referansen (fiks-runde 1, B-L3): ellers kunne samme sti/noekkel
-- aldri registreres paa nytt etter en avvikling (id-en er derimot aldri gjenbrukbar: avvikling er irreversibel).
CREATE UNIQUE INDEX platform_secret_registry_vault_ref_uq ON platform_secret_registry (environment, vault_path, vault_key) WHERE status <> 'retired';
CREATE INDEX platform_secret_registry_status_idx ON platform_secret_registry (status, environment);

REVOKE ALL ON TABLE platform_rotation_policy, platform_secret_registry FROM PUBLIC;
-- Eksplisitt ogsaa fra appens roller (fiks-runde 1, A-L4): en no-op uten drift, men en tidligere `ALTER DEFAULT PRIVILEGES ... TO jarvis_app` kan ikke gi tenant-runtime tilgang til disse tabellene.
REVOKE ALL ON TABLE platform_rotation_policy, platform_secret_registry FROM jarvis_app, jarvis_definer;
GRANT USAGE ON SCHEMA public TO jarvis_platform;
GRANT SELECT ON platform_rotation_policy TO jarvis_platform;
GRANT UPDATE (max_age_days, updated_at, updated_by) ON platform_rotation_policy TO jarvis_platform;
GRANT SELECT, INSERT ON platform_secret_registry TO jarvis_platform;
-- Uforanderlig for platform-rollen: platform_secret_id, environment, created_at, created_by (identitet og opprinnelse). Alt annet er muterbart OG revisjonsplikt (se 173).
GRANT UPDATE (category, display_name, purpose, owner_role, storage, vault_path, vault_key, legacy_ref, legacy_removed_at, allowed_services, risk_class, rotation_policy, max_age_days_override,
              break_glass_policy, status, rotation_due_reason, last_rotated_at, last_used_at, last_used_by_service, retired_at, version, updated_at, updated_by)
  ON platform_secret_registry TO jarvis_platform;
