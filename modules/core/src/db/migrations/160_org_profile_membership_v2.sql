-- WP-MC2 (HF3 MC-2, D-497): ORGANISASJONSPROFIL (1:1 mot tenants), MEDLEMSKAP V2 og ORG-LIVSSYKLUS. EXPAND-ONLY og append-only (forover-only, ingen DROP/RENAME/TRUNCATE/DELETE); flagg AV = dagens atferd.
--
-- ORG = TENANT (D-21/PC-3): ingen ny `org_id`-kolonne på de ~180 tabellene. «Organisasjonen» er `tenants`; `organizations` (ubrukt i kode) omformes til en 1:1-PROFIL (juridisk identitet, livssyklus, eier, eierskapsrelasjon),
-- og `person_tenants` UTVIDES til medlemskap v2 (status, typede roller, grenser, gyldighetsvindu, epoke) i stedet for en ny, parallell `organization_memberships`-tabell (HF3 §0.2 anti-duplisering).
-- Hva som LESES av kode er flagget (`JARVIS_MC_MEMBERSHIP_V2`, eksakt true): `IdentityService.checkAuthorizationOn` leser status/gyldighet/livssyklus kun når flagget er PÅ. Kolonnene her har standarder som gjør at
-- alle eksisterende INSERT-er (uten de nye kolonnene) og alle eksisterende rader er gyldige og atferdslike main.
--
-- Klassifisering (MC8a): de to NYE tabellene under er annotert ORG_OWNED. `organizations` og `person_tenants` er FROSNE (migrasjon 148 eller eldre) og står allerede i baseline-manifestet som ORG_OWNED; en annotasjon for dem avvises av linten
-- (`annotation_for_frozen_table`). Begge får her en tenant-først-indeks (MC8a-F4), så de to `tenant_index_missing`-unntakene i baseline er rettet og fjernet (baseline krymper).
--
-- Rettigheter (minste privilegium): INGEN ny GRANT på `organizations`/`person_tenants` (runtime-rollen har fortsatt kun SELECT, INSERT: endring av medlemskap og livssyklus er en admin-/CLI-handling i MC-2; UPDATE-grants kommer med
-- WP-ene som har en rute som trenger dem). Ingen ny SECURITY DEFINER-funksjon (DEFINER-listen er uendret). Alle vaktene under er vanlige triggere (kjører som den som skriver).
--
-- Rollback: forover-only. Eldre kode ignorerer kolonnene/tabellene; flagget settes tilbake til AV. Se docs/runbooks/WPMC2_ORG_SCHEMA.md §10.

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 1) organizations: 1:1-profil mot tenants
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Forhåndssjekk (høyt og tydelig i stedet for en uforståelig unik-feil): tabellen var ubrukt i kode, men hvis noen har lagt inn flere profiler per tenant må det ryddes av eieren FØR migreringen kan anvendes.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM organizations GROUP BY tenant_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'organizations_not_one_to_one: flere organizations-rader per tenant - rydd manuelt (behold en rad per tenant) før migrasjon 160 kan anvendes';
  END IF;
END
$$;

ALTER TABLE organizations
  ADD COLUMN legal_name text,
  ADD COLUMN registration_id text,
  ADD COLUMN jurisdiction text,
  ADD COLUMN ownership_relation text NOT NULL DEFAULT 'owner_controlled',
  ADD COLUMN lifecycle_state text NOT NULL DEFAULT 'active',
  ADD COLUMN lifecycle_changed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN owner_person_id text,
  ADD COLUMN security_tier text,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT organizations_tenant_id_key UNIQUE (tenant_id),
  ADD CONSTRAINT organizations_relation_ck CHECK (ownership_relation IN ('owner_controlled', 'external')),
  ADD CONSTRAINT organizations_lifecycle_state_ck CHECK (lifecycle_state IN ('active', 'suspended', 'offboarding', 'archived', 'delete_pending', 'deleted')),
  ADD CONSTRAINT organizations_legal_name_ck CHECK (legal_name IS NULL OR (char_length(legal_name) BETWEEN 1 AND 200 AND legal_name !~ '[[:cntrl:]<>]')),
  ADD CONSTRAINT organizations_jurisdiction_ck CHECK (jurisdiction IS NULL OR jurisdiction ~ '^[A-Z]{2}$'),
  ADD CONSTRAINT organizations_registration_id_ck CHECK (registration_id IS NULL OR (registration_id ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$' AND jurisdiction IS NOT NULL)),
  ADD CONSTRAINT organizations_security_tier_ck CHECK (security_tier IS NULL OR security_tier ~ '^[a-z][a-z0-9_]{0,31}$'),
  -- Eieren er alltid MEDLEM av organisasjonen (sammensatt FK med tenant_id: aldri en person fra en annen tenant, jf. scope-FK-regelen). NULL = uavklart (bakfyllingen gjetter aldri).
  ADD CONSTRAINT organizations_owner_member_fk FOREIGN KEY (owner_person_id, tenant_id) REFERENCES person_tenants (person_id, tenant_id);

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 2) person_tenants: medlemskap v2 (utvidet, ikke duplisert)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- `role` (fritekst, standard `owner`) BEHOLDES uendret som den eldre etiketten: eksisterende kode og tester skriver `owner`, `member` og `delegate`. De typede rollene står i `org_roles` (lukket vokabular, HF3 §10.1): alle ni er modellert,
-- men kun owner, viewer_auditor og system kan tildeles nå (kode, `ORG_ROLES_DAY1_ACTIVE`); ingen rolle har atferd i MC-2. Tom liste = ikke typet ennå (eldre rader og rader opprettet av eldre kode); tolkningen er `effectiveOrgRoles`.
-- `membership_epoch` er server-eid: økes av vakten under ved enhver endring av status/roller/grenser/gyldighet og kan aldri skrives direkte (kolonne-UPDATE-rettigheter gis aldri for den). Brukes senere til umiddelbar grant-invalidering.
ALTER TABLE person_tenants
  ADD COLUMN status text NOT NULL DEFAULT 'active',
  ADD COLUMN status_reason text,
  ADD COLUMN status_changed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN org_roles text[] NOT NULL DEFAULT '{}',
  ADD COLUMN limits jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN valid_from timestamptz,
  ADD COLUMN valid_to timestamptz,
  ADD COLUMN membership_epoch bigint NOT NULL DEFAULT 1,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT person_tenants_status_ck CHECK (status IN ('invited', 'active', 'suspended', 'revoked')),
  ADD CONSTRAINT person_tenants_status_reason_ck CHECK (status_reason IS NULL OR char_length(status_reason) BETWEEN 1 AND 500),
  -- En suspendert eller tilbakekalt tilgang har alltid en skriftlig årsak.
  ADD CONSTRAINT person_tenants_status_reason_required_ck CHECK (status NOT IN ('suspended', 'revoked') OR status_reason IS NOT NULL),
  ADD CONSTRAINT person_tenants_org_roles_ck CHECK (org_roles <@ ARRAY['owner', 'viewer_auditor', 'system', 'admin', 'finance', 'marketing', 'developer', 'support', 'operator']::text[] AND cardinality(org_roles) <= 9),
  ADD CONSTRAINT person_tenants_limits_ck CHECK (jsonb_typeof(limits) = 'object' AND octet_length(limits::text) <= 1024),
  ADD CONSTRAINT person_tenants_validity_ck CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_to > valid_from),
  ADD CONSTRAINT person_tenants_epoch_ck CHECK (membership_epoch >= 1);

-- Bakfyll av typede roller FØR epoke-vakten finnes (en bakfylling er ikke en endring: epoken forblir 1): den eldre fritekst-rollen `owner` er eier-rollen og blir {owner}; alt annet forblir {} (minste privilegium).
UPDATE person_tenants SET org_roles = ARRAY['owner']::text[] WHERE role = 'owner';

-- MC8a-F4 (tenant-først-indeks): oppslag per tenant (medlemsliste, eier-telling, bakfylling) går via denne.
CREATE INDEX person_tenants_tenant_idx ON person_tenants (tenant_id);

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 3) org_lifecycle_events: varig, append-only livssyklushistorikk
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Hver endring av `organizations.lifecycle_state` har NØYAKTIG én rad her, skrevet i SAMME transaksjon (utsatt constraint-trigger under: umulig med rå SQL også). `from_state IS NULL` = første rad («historikk starter her»).
-- `facts` er ATTESTASJONENE overgangen krevde (boolske, f.eks. owner_confirmed/legal_hold_clear); `evidence_ref` er en PEKER (id, aldri innhold), f.eks. kvitteringen fra sletting. `txid` binder raden til transaksjonen.
-- Radene er revisjonsbevis (APPEND_ONLY_EVIDENCE i erasure-baselinen): ingen UPDATE/DELETE/TRUNCATE for noen, ingen slik grant for runtime-rollen.
-- `occurred_at` er `clock_timestamp()` (innsettingsøyeblikket), IKKE `now()` (transaksjonsstart): tjenesten låser profilraden etter transaksjonsstart, så med `now()` kunne en transaksjon som startet først men tok låsen sist få tidligste tidsstempel og tidslinjen
-- (`ORDER BY occurred_at`) feilordnes under samtidige overganger (fiks-runde 2, delta-review B N1). Kjeden (fra/til) var og er riktig; tidsstempelet følger nå radlåsens rekkefølge, og flere overganger i én transaksjon får stigende tidsstempel.
-- jarvis-class: org_lifecycle_events ORG_OWNED
CREATE TABLE org_lifecycle_events (
  event_id        text NOT NULL,
  tenant_id       text NOT NULL REFERENCES tenants (tenant_id),
  from_state      text CHECK (from_state IS NULL OR from_state IN ('active', 'suspended', 'offboarding', 'archived', 'delete_pending', 'deleted')),
  to_state        text NOT NULL CHECK (to_state IN ('active', 'suspended', 'offboarding', 'archived', 'delete_pending', 'deleted')),
  actor_kind      text NOT NULL CHECK (actor_kind IN ('owner', 'system', 'migration')),
  actor_person_id text REFERENCES people (person_id),
  reason          text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  evidence_ref    text CHECK (evidence_ref IS NULL OR char_length(evidence_ref) BETWEEN 1 AND 200),
  facts           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(facts) = 'object' AND octet_length(facts::text) <= 2048),
  txid            bigint NOT NULL DEFAULT txid_current(),
  occurred_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, event_id),
  CHECK (from_state IS NULL OR from_state <> to_state),
  -- Eier-handlinger bærer alltid hvem; øvrige aktører bærer aldri en person.
  CHECK ((actor_kind = 'owner') = (actor_person_id IS NOT NULL)),
  -- Kun LOVLIGE par (speiler `ORG_LIFECYCLE_PAIRS` i packages/contracts/src/organization.ts - en test holder de to i takt).
  CHECK (
    from_state IS NULL
    OR (from_state || '>' || to_state) = ANY (ARRAY[
      'active>suspended', 'active>offboarding',
      'suspended>active', 'suspended>offboarding',
      'offboarding>suspended', 'offboarding>archived',
      'archived>suspended', 'archived>delete_pending',
      'delete_pending>archived', 'delete_pending>deleted'
    ])
  ),
  -- Første rad (fra-tilstand NULL) er `active` (opprettelse) eller en bakfylling/systemhandling som beskriver dagens tilstand.
  CHECK (from_state IS NOT NULL OR to_state = 'active' OR actor_kind IN ('migration', 'system'))
);
CREATE INDEX org_lifecycle_events_timeline_idx ON org_lifecycle_events (tenant_id, occurred_at, event_id);

CREATE TRIGGER org_lifecycle_events_append_only
  BEFORE UPDATE OR DELETE ON org_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER org_lifecycle_events_no_truncate
  BEFORE TRUNCATE ON org_lifecycle_events
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();

ALTER TABLE org_lifecycle_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_lifecycle_events FORCE ROW LEVEL SECURITY;
CREATE POLICY org_lifecycle_events_tenant ON org_lifecycle_events
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Kun lesing og innsetting (provisjonering skriver opprettelsesraden via runtime-rollen); aldri UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT ON org_lifecycle_events TO jarvis_app;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 4) business_units: dormant struktur (HF3 §2 «Business Unit»; MC-7 org/BU-match og MC-10 budsjett refererer den)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Tom og uten kode som bruker den: en intern produkt-/avdelingsgrense i organisasjonen (kan senere skilles ut til eget AS). `budget_profile` er en PEKER til en senere budsjettprofil (MC-10 eier `budgets`; ingenting håndheves her).
-- Nøkkelen er (tenant_id, business_unit_id): en enhet kan aldri kollidere med eller avsløres via en annen tenants id, og senere tabeller kan bruke en sammensatt FK med tenant_id.
-- jarvis-class: business_units ORG_OWNED
CREATE TABLE business_units (
  business_unit_id text NOT NULL,
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  budget_profile   text CHECK (budget_profile IS NULL OR char_length(budget_profile) BETWEEN 1 AND 80),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, business_unit_id),
  UNIQUE (tenant_id, name)
);

ALTER TABLE business_units ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_units FORCE ROW LEVEL SECURITY;
CREATE POLICY business_units_tenant ON business_units
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Ingen kode skriver her ennå: kun lesing for runtime-rollen (skriverettigheter gis av WP-en som bygger en rute).
GRANT SELECT ON business_units TO jarvis_app;

-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 5) Vakter (vanlige triggere, ingen SECURITY DEFINER)
-- ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Org-vakt: kun lovlige livssyklus-overganger (speiler `ORG_LIFECYCLE_PAIRS`); `ownership_relation` er UFORANDERLIG med mindre sesjonen eksplisitt setter `jarvis.org_relation_change = 'on'` i samme transaksjon (eierskapsoverdragelse er en
-- runbook-handling, HF3 §13.6) - og HVER slik endring revideres her uansett kodevei. Å flytte en ekstern tenant til `owner_controlled` ville ellers åpne veien inn i owner_tenants. Dette er en vakt mot FEIL kodeveier, ikke mot en
-- kompromittert prosess (den kan sette variabelen selv; den som kan det har allerede skrivetilgang til tabellen).
CREATE FUNCTION jarvis_org_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state THEN
    IF NOT ((OLD.lifecycle_state || '>' || NEW.lifecycle_state) = ANY (ARRAY[
      'active>suspended', 'active>offboarding',
      'suspended>active', 'suspended>offboarding',
      'offboarding>suspended', 'offboarding>archived',
      'archived>suspended', 'archived>delete_pending',
      'delete_pending>archived', 'delete_pending>deleted'
    ])) THEN
      RAISE EXCEPTION 'org_lifecycle_transition_illegal: % -> %', OLD.lifecycle_state, NEW.lifecycle_state USING ERRCODE = '23514';
    END IF;
    -- Karens (HF3 §13.4): delete_pending -> deleted krever at organisasjonen har stått i delete_pending i minst karensen. 720 timer = 30 døgn = `DEFAULT_ORG_COOLING_OFF_DAYS` i packages/contracts (en test holder de to i takt);
    -- uttrykt i timer og ikke døgn, så sommertid ikke flytter grensen (tjenesten regner med faste 24 timer per døgn). Samme klokke som tjenesten: databasens `now()`.
    IF OLD.lifecycle_state = 'delete_pending' AND NEW.lifecycle_state = 'deleted' AND OLD.lifecycle_changed_at > now() - interval '720 hours' THEN
      RAISE EXCEPTION 'org_cooling_off_not_elapsed: %', OLD.tenant_id USING ERRCODE = '23514';
    END IF;
    NEW.lifecycle_changed_at := now();
  ELSIF NEW.lifecycle_changed_at IS DISTINCT FROM OLD.lifecycle_changed_at THEN
    -- Tidsstempelet er karensens klokke: det flyttes kun av en tilstandsendring (over), aldri direkte (ellers kunne karensen nullstilles eller forkortes).
    RAISE EXCEPTION 'org_lifecycle_changed_at_not_writable: %', OLD.tenant_id USING ERRCODE = '23514';
  END IF;
  IF NEW.ownership_relation IS DISTINCT FROM OLD.ownership_relation THEN
    IF current_setting('jarvis.org_relation_change', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'org_relation_change_not_authorized: %', OLD.tenant_id USING ERRCODE = '23514';
    END IF;
    INSERT INTO audit_events (tenant_id, person_id, type, decision, reason, payload, actor_kind)
    VALUES (NEW.tenant_id, 'system', 'org.relation_changed', 'ALLOW', 'org_relation_changed',
            jsonb_build_object('from', OLD.ownership_relation, 'to', NEW.ownership_relation), 'system');
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER organizations_lifecycle_guard
  BEFORE UPDATE ON organizations
  FOR EACH ROW EXECUTE FUNCTION jarvis_org_lifecycle_guard();

-- INSERT-vakter (fiks-runde 1, F2/F3): runtime-rollen (NOSUPERUSER, NOBYPASSRLS) har INSERT på `organizations` og `org_lifecycle_events` (provisjonering skriver profilen og opprettelseshendelsen). Uten disse vaktene kunne en kompromittert
-- runtime opprette en profil direkte i `deleted`/`archived` (lås en tenant ute, eller stoppe oppstarten) eller forfalske historikk. Vaktene gjelder KUN roller uten SUPERUSER/BYPASSRLS: admin-banen (migrate-rollen: bakfylling 161, eier-CLI, restore, fixtures)
-- er uberørt, og en superbruker kan uansett slå av alle triggere (`session_replication_role`). Dette er en vakt mot en kompromittert RUNTIME, ikke mot en kompromittert admin. `reason`, `facts` og aktør er fortsatt skrevet av kalleren (samme tillitsnivå som audit_events).
-- Begge vaktfunksjonene har `SET search_path = pg_catalog, public, pg_temp` (fiks-runde 2, delta-review A D1): `TEMP` er et PUBLIC-privilegium, og `pg_temp` søkes ellers FØR `pg_catalog`/`public` for relasjoner, så en kompromittert runtime kunne skjule `pg_roles`,
-- `organizations`, `org_lifecycle_events` og `tenants` med temp-tabeller og slippe forbi vaktene. Med `pg_temp` sist i stien (og funksjonene INVOKER) treffer de ukvalifiserte navnene alltid de ekte tabellene.
CREATE FUNCTION jarvis_org_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.lifecycle_state IS DISTINCT FROM 'active'
     AND NOT COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false) THEN
    RAISE EXCEPTION 'org_insert_not_active: % (%)', NEW.tenant_id, NEW.lifecycle_state USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER organizations_insert_guard
  BEFORE INSERT ON organizations
  FOR EACH ROW EXECUTE FUNCTION jarvis_org_insert_guard();

-- Hendelsesvakt (runtime): en hendelse må beskrive organisasjonens FAKTISKE tilstand (`to_state` = profilens `lifecycle_state`, så en hendelse uten tilstandsendring avvises) og kjede seg på forrige hendelse (`from_state` = forrige `to_state`;
-- den første raden har `from_state` NULL). Da kan runtime kun skrive «historikk starter her» for en NY profil. `occurred_at` og `txid` settes av databasen (ingen baklengs tid, ingen falsk transaksjons-id).
CREATE FUNCTION jarvis_org_lifecycle_events_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org_state text;
  last_to   text;
BEGIN
  IF COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false) THEN
    RETURN NEW;
  END IF;
  -- En rad for en tenant sesjonen ikke ser (en annen tenant, ingen kontekst, en ukjent tenant: `tenants` har RLS) avvises av RLS (WITH CHECK) eller FK rett etter denne vakten, med deres egen feilmelding (ikke en villedende tilstandsfeil).
  IF NOT EXISTS (SELECT 1 FROM tenants t WHERE t.tenant_id = NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  SELECT o.lifecycle_state INTO org_state FROM organizations o WHERE o.tenant_id = NEW.tenant_id;
  IF org_state IS DISTINCT FROM NEW.to_state THEN
    RAISE EXCEPTION 'org_event_state_mismatch: %', NEW.tenant_id USING ERRCODE = '23514';
  END IF;
  SELECT e.to_state INTO last_to FROM org_lifecycle_events e WHERE e.tenant_id = NEW.tenant_id ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT 1;
  IF NEW.from_state IS DISTINCT FROM last_to THEN
    RAISE EXCEPTION 'org_event_chain_broken: %', NEW.tenant_id USING ERRCODE = '23514';
  END IF;
  NEW.occurred_at := clock_timestamp();
  NEW.txid := txid_current();
  RETURN NEW;
END
$$;
CREATE TRIGGER org_lifecycle_events_insert_guard
  BEFORE INSERT ON org_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION jarvis_org_lifecycle_events_insert_guard();

-- Hver endring av `lifecycle_state` MÅ ha en hendelsesrad (fra -> til) skrevet i SAMME transaksjon. Utsatt til commit, så rekkefølgen UPDATE/INSERT er likegyldig (samme mønster som incidents, 096).
CREATE FUNCTION jarvis_org_lifecycle_requires_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state AND NOT EXISTS (
    SELECT 1 FROM org_lifecycle_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.from_state = OLD.lifecycle_state AND e.to_state = NEW.lifecycle_state AND e.txid = txid_current()
  ) THEN
    RAISE EXCEPTION 'org_lifecycle_change_without_event: %', NEW.tenant_id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER organizations_lifecycle_requires_event_trg
  AFTER UPDATE OF lifecycle_state ON organizations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION jarvis_org_lifecycle_requires_event();

-- Medlemskapsvakt: (1) `membership_epoch` kan aldri skrives direkte; (2) statusen følger de lovlige parene (speiler `MEMBERSHIP_STATUS_PAIRS`); (3) et tilbakekalt medlemskap er uforanderlig til det inviteres på nytt (revoked -> invited);
-- (4) epoken økes med nøyaktig 1 ved HVER endring av status/rolle/typede roller/grenser/gyldighet (ikke ved en ren årsaksendring eller en no-op), så et grant bundet til en epoke slutter å gjelde ved første endring.
CREATE FUNCTION jarvis_person_tenants_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.membership_epoch IS DISTINCT FROM OLD.membership_epoch THEN
    RAISE EXCEPTION 'membership_epoch_not_writable: %/%', OLD.person_id, OLD.tenant_id USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status || '>' || NEW.status) = ANY (ARRAY[
      'invited>active', 'invited>revoked',
      'active>suspended', 'active>revoked',
      'suspended>active', 'suspended>revoked',
      'revoked>invited'
    ])) THEN
      RAISE EXCEPTION 'membership_status_transition_illegal: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    NEW.status_changed_at := now();
  ELSIF OLD.status = 'revoked'
    AND (NEW.role, NEW.org_roles, NEW.limits, NEW.valid_from, NEW.valid_to) IS DISTINCT FROM (OLD.role, OLD.org_roles, OLD.limits, OLD.valid_from, OLD.valid_to) THEN
    RAISE EXCEPTION 'membership_revoked_is_immutable: %/%', OLD.person_id, OLD.tenant_id USING ERRCODE = '23514';
  END IF;
  IF (NEW.status, NEW.role, NEW.org_roles, NEW.limits, NEW.valid_from, NEW.valid_to) IS DISTINCT FROM (OLD.status, OLD.role, OLD.org_roles, OLD.limits, OLD.valid_from, OLD.valid_to) THEN
    NEW.membership_epoch := OLD.membership_epoch + 1;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER person_tenants_guard
  BEFORE UPDATE ON person_tenants
  FOR EACH ROW EXECUTE FUNCTION jarvis_person_tenants_guard();
