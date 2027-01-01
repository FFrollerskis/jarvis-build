-- WP-JX4b del a: reversibel sammenslåing og oppdeling av selskaper og kontakter (CRM-fullføringen på Business Graph).
--
-- DORMANT uten JARVIS_CRM_IMPORT=on: verktøyene som kan slå sammen registreres ikke, så tabellen er tom. De merge-bevisste lesingene er datadrevne (ingen flagg): uten rader i tabellen er alt uendret.
--
-- D-64 (Core-vs-Adapter): Jarvis eier hele den kanoniske modellen (JARVIS_CANONICAL). Ingen leverandør, ingen kjerneavhengighet.
--
--  1. `business_merge_ledger`: ÉN append-only rad per merge og per split (kun id-er, ALDRI navn, e-post eller telefon). En split er en NY rad med `reverses_merge_id`; ingen rad endres noensinne. Samtykketilstanden
--     løses over merge-gruppen fra DENNE tabellen (aldri fra flagget og aldri fra `merged_into_id`), så en merge aldri kan gi nytt samtykke.
--  2. `merged_into_id` på selskap og kontakt (expand-only, nullbar): en sammenslått rad blir stående (tombstone). Lesinger utelater den; en split fjerner pekeren.
--  3. Vakter i databasen, for HVER skriver (ikke bare modulen): ingen NY eller ENDRET referanse til en sammenslått rad i samme område, og ingen peker i `merged_into_id` til noe annet enn en aktiv rad i samme område
--     (dermed ingen sirkler). `consent_decisions` og `consent_enforcement_events` har BEVISST ingen vakt: de er append-only, flyttes aldri, og et samtykke på en sammenslått rad må kunne registreres.
--     Referansevaktene er AFTER-triggere: en BEFORE INSERT ville også fyrt for et `ON CONFLICT`-gjentak av en kildehendelse, der ingen ny kobling skrives.
--  4. `business_change_log` får entitetstypene `company`/`contact` og handlingene `merge`/`split`.
--
-- WP-SHADOW1: HVER funksjon bærer `SET search_path = pg_catalog, public, pg_temp` selv, og tabellene leses fullt kvalifisert (`public.`).
-- Rollback: forover-only. Eldre kode kjenner verken kolonnene eller tabellen: før en eldre versjon kjøres mot en database med sammenslåinger må de deles opp (split), ellers ville den eldre koden lese
-- samtykke per enkeltrad og vise sammenslåtte rader som egne (se runbooken).

-- 1. Ledgeren -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- Kun id-er: objekt `{"tabell.kolonne": [[nøkkeldel, ...], ...]}` der hver del er en id (ingen mellomrom, ingen @, ingen tegn utenfor id-alfabetet). En CHECK kan ikke bruke subspørringer; en funksjon kan.
CREATE FUNCTION business_merge_moved_ids_only(p_moved jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_key  text;
  v_rows jsonb;
  v_row  jsonb;
  v_part jsonb;
BEGIN
  IF p_moved IS NULL OR jsonb_typeof(p_moved) <> 'object' THEN RETURN false; END IF;
  FOR v_key, v_rows IN SELECT key, value FROM jsonb_each(p_moved) LOOP
    IF v_key !~ '^[a-z_]+\.[a-z_]+$' OR jsonb_typeof(v_rows) <> 'array' THEN RETURN false; END IF;
    FOR v_row IN SELECT value FROM jsonb_array_elements(v_rows) LOOP
      IF jsonb_typeof(v_row) <> 'array' THEN RETURN false; END IF;
      FOR v_part IN SELECT value FROM jsonb_array_elements(v_row) LOOP
        IF jsonb_typeof(v_part) <> 'string' OR (v_part #>> '{}') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' THEN RETURN false; END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION business_merge_moved_ids_only(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION business_merge_moved_ids_only(jsonb) TO jarvis_app;

-- jarvis-class: business_merge_ledger ORG_OWNED
CREATE TABLE business_merge_ledger (
  merge_id               text NOT NULL,
  tenant_id              text NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id        text NOT NULL CHECK (memory_space_id IN ('personal','business','project','health','home','guest','shared')),
  entity_type            text NOT NULL CHECK (entity_type IN ('company', 'contact')),
  action                 text NOT NULL CHECK (action IN ('merge', 'split')),
  source_id              text NOT NULL,
  target_id              text NOT NULL,
  moved                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason_code            text NOT NULL CHECK (reason_code IN ('email_exact', 'phone_e164', 'name_same_company', 'company_domain', 'manual', 'split_requested')),
  performed_by_person_id text NOT NULL,
  source                 text NOT NULL CHECK (source ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  task_id                text,
  session_id             text,
  reverses_merge_id      text,
  created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT business_merge_ledger_pkey PRIMARY KEY (tenant_id, merge_id),
  CONSTRAINT business_merge_ledger_reverses_fk FOREIGN KEY (tenant_id, reverses_merge_id) REFERENCES business_merge_ledger (tenant_id, merge_id),
  CONSTRAINT business_merge_ledger_ids_ck CHECK (
    merge_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    AND source_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    AND target_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    AND performed_by_person_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    AND (task_id IS NULL OR task_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
    AND (session_id IS NULL OR session_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
  ),
  CONSTRAINT business_merge_ledger_not_self CHECK (source_id <> target_id),
  CONSTRAINT business_merge_ledger_reversal_ck CHECK ((action = 'split') = (reverses_merge_id IS NOT NULL)),
  CONSTRAINT business_merge_ledger_reason_ck CHECK ((action = 'split') = (reason_code = 'split_requested')),
  CONSTRAINT business_merge_ledger_moved_ids_ck CHECK (business_merge_moved_ids_only(moved))
);
-- En merge kan bare deles opp ÉN gang.
CREATE UNIQUE INDEX business_merge_ledger_reversal_uq ON business_merge_ledger (tenant_id, reverses_merge_id) WHERE reverses_merge_id IS NOT NULL;
CREATE INDEX business_merge_ledger_source_idx ON business_merge_ledger (tenant_id, entity_type, source_id);
CREATE INDEX business_merge_ledger_target_idx ON business_merge_ledger (tenant_id, entity_type, target_id);

ALTER TABLE business_merge_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_merge_ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY business_merge_ledger_tenant ON business_merge_ledger
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY business_merge_ledger_space ON business_merge_ledger AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

-- Append-only: ingen UPDATE (heller ikke for eieren av tabellen) og ingen TRUNCATE; DELETE kun i en slettetransaksjon (`jarvis.erasure_in_progress`, samme transaksjonslokale GUC som 062/101/190).
GRANT SELECT, INSERT, DELETE ON business_merge_ledger TO jarvis_app;

CREATE FUNCTION business_merge_ledger_forbid_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'business_merge_ledger:append_only % er forbudt', TG_OP USING ERRCODE = 'check_violation';
END;
$$;

CREATE FUNCTION business_merge_ledger_no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF pg_catalog.current_setting('jarvis.erasure_in_progress', true) = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'business_merge_ledger:delete_forbidden' USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER business_merge_ledger_no_update BEFORE UPDATE ON business_merge_ledger FOR EACH ROW EXECUTE FUNCTION business_merge_ledger_forbid_mutation();
CREATE TRIGGER business_merge_ledger_no_truncate BEFORE TRUNCATE ON business_merge_ledger FOR EACH STATEMENT EXECUTE FUNCTION business_merge_ledger_forbid_mutation();
CREATE TRIGGER business_merge_ledger_no_delete BEFORE DELETE ON business_merge_ledger FOR EACH ROW EXECUTE FUNCTION business_merge_ledger_no_delete();

-- 2. Tombstone-pekeren (expand-only) ------------------------------------------------------------------------------------------------------------------------------------------------------------------

ALTER TABLE business_companies ADD COLUMN merged_into_id text;
ALTER TABLE business_companies
  ADD CONSTRAINT business_companies_merged_into_tenant_fkey FOREIGN KEY (tenant_id, merged_into_id) REFERENCES business_companies (tenant_id, company_id),
  ADD CONSTRAINT business_companies_merged_into_not_self CHECK (merged_into_id IS DISTINCT FROM company_id);
CREATE INDEX business_companies_merged_into_idx ON business_companies (tenant_id, merged_into_id) WHERE merged_into_id IS NOT NULL;

ALTER TABLE business_contacts ADD COLUMN merged_into_id text;
ALTER TABLE business_contacts
  ADD CONSTRAINT business_contacts_merged_into_tenant_fkey FOREIGN KEY (tenant_id, merged_into_id) REFERENCES business_contacts (tenant_id, contact_id),
  ADD CONSTRAINT business_contacts_merged_into_not_self CHECK (merged_into_id IS DISTINCT FROM contact_id);
CREATE INDEX business_contacts_merged_into_idx ON business_contacts (tenant_id, merged_into_id) WHERE merged_into_id IS NOT NULL;

-- 3. Vaktene ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

-- En NY eller ENDRET referanse til en sammenslått rad i SAMME område avvises. `FOR KEY SHARE` kolliderer med merge-en sin `FOR UPDATE`, så en skriving som løper samtidig venter til merge-en har
-- committet og ser da pekeren. Referanser på tvers av område (eldre data) er ikke denne vaktens sak: de flyttes heller aldri av en merge.
CREATE FUNCTION business_reference_not_merged() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_new  text;
  v_into text;
BEGIN
  v_new := to_jsonb(NEW) ->> TG_ARGV[0];
  IF v_new IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF v_new IS NOT DISTINCT FROM (to_jsonb(OLD) ->> TG_ARGV[0]) THEN RETURN NULL; END IF;
  END IF;
  IF TG_ARGV[1] = 'company' THEN
    SELECT p.merged_into_id INTO v_into FROM public.business_companies p
     WHERE p.tenant_id = NEW.tenant_id AND p.memory_space_id = NEW.memory_space_id AND p.company_id = v_new FOR KEY SHARE;
  ELSE
    SELECT p.merged_into_id INTO v_into FROM public.business_contacts p
     WHERE p.tenant_id = NEW.tenant_id AND p.memory_space_id = NEW.memory_space_id AND p.contact_id = v_new FOR KEY SHARE;
  END IF;
  IF v_into IS NOT NULL THEN
    RAISE EXCEPTION 'business_reference_merged: %.% peker paa en sammenslaatt rad', TG_TABLE_NAME, TG_ARGV[0] USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

-- Pekeren selv: kun til en AKTIV rad i samme tenant og område (dermed ingen sirkler og ingen kjede som lages til en sammenslått rad). `FOR SHARE`, ikke `FOR KEY SHARE`: en annen skrivers endring av pekeren på
-- målet tar bare `FOR NO KEY UPDATE`, som `FOR KEY SHARE` slipper forbi - to samtidige skrivere kunne da lage en sirkel (a -> b og b -> a).
CREATE FUNCTION business_merged_into_target() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_found boolean;
  v_into  text;
BEGIN
  IF NEW.merged_into_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.merged_into_id IS NOT DISTINCT FROM OLD.merged_into_id THEN RETURN NEW; END IF;
  END IF;
  IF TG_TABLE_NAME = 'business_companies' THEN
    SELECT true, p.merged_into_id INTO v_found, v_into FROM public.business_companies p
     WHERE p.tenant_id = NEW.tenant_id AND p.memory_space_id = NEW.memory_space_id AND p.company_id = NEW.merged_into_id FOR SHARE;
  ELSE
    SELECT true, p.merged_into_id INTO v_found, v_into FROM public.business_contacts p
     WHERE p.tenant_id = NEW.tenant_id AND p.memory_space_id = NEW.memory_space_id AND p.contact_id = NEW.merged_into_id FOR SHARE;
  END IF;
  IF v_found IS NOT TRUE OR v_into IS NOT NULL THEN
    RAISE EXCEPTION 'business_merge_target_invalid: % kan bare peke paa en aktiv rad i samme omraade', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER business_companies_merged_into_target BEFORE INSERT OR UPDATE OF merged_into_id ON business_companies FOR EACH ROW EXECUTE FUNCTION business_merged_into_target();
CREATE TRIGGER business_contacts_merged_into_target BEFORE INSERT OR UPDATE OF merged_into_id ON business_contacts FOR EACH ROW EXECUTE FUNCTION business_merged_into_target();

-- Alle referanser til selskap.
CREATE TRIGGER business_contacts_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON business_contacts FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER business_leads_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON business_leads FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER business_opportunities_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON business_opportunities FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER business_activities_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON business_activities FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER business_followups_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON business_followups FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER business_open_loops_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON business_open_loops FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER support_tickets_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON support_tickets FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER contracts_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON contracts FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER product_items_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON product_items FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER operations_vendors_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON operations_vendors FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER product_usage_accounts_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON product_usage_accounts FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');
CREATE TRIGGER business_churn_assessments_company_id_merged_ref AFTER INSERT OR UPDATE OF company_id ON business_churn_assessments FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('company_id', 'company');

-- Alle referanser til kontakt (samtykketabellene er bevisst utenfor, se toppen).
CREATE TRIGGER business_leads_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON business_leads FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER business_opportunities_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON business_opportunities FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER business_activities_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON business_activities FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER business_followups_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON business_followups FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER business_open_loops_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON business_open_loops FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER support_tickets_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON support_tickets FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER contracts_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON contracts FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER product_items_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON product_items FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER operations_vendors_contact_id_merged_ref AFTER INSERT OR UPDATE OF contact_id ON operations_vendors FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('contact_id', 'contact');
CREATE TRIGGER conversation_identities_linked_business_contact_id_merged_ref AFTER INSERT OR UPDATE OF linked_business_contact_id ON conversation_identities FOR EACH ROW EXECUTE FUNCTION business_reference_not_merged('linked_business_contact_id', 'contact');

-- 4. Endringsloggen får de nye typene -----------------------------------------------------------------------------------------------------------------------------------------------------------------

ALTER TABLE business_change_log DROP CONSTRAINT business_change_log_entity_type_check;
ALTER TABLE business_change_log ADD CONSTRAINT business_change_log_entity_type_check CHECK (entity_type IN ('lead', 'opportunity', 'company', 'contact'));
ALTER TABLE business_change_log DROP CONSTRAINT business_change_log_action_check;
ALTER TABLE business_change_log ADD CONSTRAINT business_change_log_action_check CHECK (action IN ('create', 'update', 'set_status', 'move_stage', 'set_next_action', 'close', 'delete', 'merge', 'split'));
