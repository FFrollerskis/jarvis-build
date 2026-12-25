-- WP-MC10 (HF3 MC-10, D-497) del a: ORG-BUDSJETTER (HF3 `budgets`). EXPAND-ONLY og append-only (forover-only; ingen DROP/RENAME/TRUNCATE/DELETE av eksisterende data). Flagget `JARVIS_MC_FINANCE_ORG` (off/observe/enforce) styrer hva KODEN
-- gjør med tabellen; databasevaktene under gjelder alltid.
--
-- HVA: `finance_budgets` er org-ens VALGFRIE utgiftstak (ingen rad = ingen grense) som VERSJONERTE, uforanderlige rader: en endring (også pensjonering) er en NY rad med versjon = forrige + 1 for samme budget_id (aldri UPDATE). «Gjeldende»
-- budsjett er høyeste versjon pr budget_id, og gjelder kun når den er `active`. Filtrene: provider (NULL = alle) og category (firesifret hovedkonto; NULL = alle). period er UTC-kalendermåned, -kvartal eller -år. Beløpene er i minste
-- enhet i `currency` (ingen omregning). business_unit_id (NULL = hele org-en) finnes i formen (HF3), men uten BU-attributt på betalingsintensjonene kan et BU-budsjett ikke håndheves: CLI-en avviser det, og evaluatoren NEKTER
-- (budget_scope_unsupported) hvis en aktiv BU-rad likevel finnes (aldri stille uhåndhevet). D-64: budsjettet er JARVIS_CANONICAL (ingen leverandør, ingen SDK).
--
-- Klassifisering (MC8a): ORG_OWNED (tenant-eid, RLS FORCE med WITH CHECK). Rettigheter (minste privilegium): runtime-rollen har KUN SELECT: budsjett skrives kun av eieren via admin-/CLI-stien (`ops/nas/finance-budget.sh`, migrate-tjenesten),
-- aldri av runtime, modell eller verktøy. Historikken kan aldri endres eller slettes, heller ikke av admin uten å avslå triggeren eksplisitt.
-- Ingen SECURITY DEFINER; HVER ny triggerfunksjon har `SET search_path = pg_catalog, public, pg_temp` i sin EGEN definisjon (WP-SHADOW1).
--
-- Rollback: forover-only (migratoren har ingen ned-migrasjoner). Tabellen kan stå urørt: eldre kode ignorerer den, og flagget settes tilbake til `off`. Se docs/runbooks/WPMC10_FINANCE_ORG.md.

-- jarvis-class: finance_budgets ORG_OWNED
CREATE TABLE finance_budgets (
  tenant_id        text        NOT NULL REFERENCES tenants (tenant_id),
  budget_id        text        NOT NULL,
  version          integer     NOT NULL,
  business_unit_id text,
  provider         text,
  category         text,
  period           text        NOT NULL,
  currency         text        NOT NULL,
  hard_limit_minor bigint      NOT NULL,
  soft_limit_minor bigint,
  status           text        NOT NULL,
  -- `person:<id>` (eier-handling) eller `system:<kilde>`; aldri fritekst eller navn.
  created_by       text        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, budget_id, version),
  -- Sammensatt FK med tenant_id: et budsjett kan aldri peke på en annen org sin enhet (MATCH SIMPLE: NULL = hele org-en).
  FOREIGN KEY (tenant_id, business_unit_id) REFERENCES business_units (tenant_id, business_unit_id),
  CONSTRAINT finance_budgets_budget_id_ck CHECK (budget_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  CONSTRAINT finance_budgets_version_ck CHECK (version >= 1),
  -- NULL-sikkert: hver nullbar kolonne har en eksplisitt `IS NULL OR`; de øvrige er NOT NULL.
  CONSTRAINT finance_budgets_provider_ck CHECK (provider IS NULL OR provider IN ('fiken', 'stripe', 'vipps', 'neonomics')),
  CONSTRAINT finance_budgets_category_ck CHECK (category IS NULL OR category ~ '^[0-9]{4}$'),
  CONSTRAINT finance_budgets_period_ck CHECK (period IN ('month', 'quarter', 'year')),
  CONSTRAINT finance_budgets_currency_ck CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT finance_budgets_hard_limit_ck CHECK (hard_limit_minor >= 0 AND hard_limit_minor <= 1000000000000000),
  CONSTRAINT finance_budgets_soft_limit_ck CHECK (soft_limit_minor IS NULL OR (soft_limit_minor >= 0 AND soft_limit_minor <= hard_limit_minor)),
  CONSTRAINT finance_budgets_status_ck CHECK (status IN ('active', 'retired')),
  CONSTRAINT finance_budgets_created_by_ck CHECK (created_by ~ '^(person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|system:[a-z_]{1,32})$')
);
-- Ingen egen indeks: primærnøkkelen (tenant_id, budget_id, version) dekker «siste versjon pr budsjett for en tenant».

ALTER TABLE finance_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY finance_budgets_tenant ON finance_budgets
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Runtime-rollen: KUN lesing. Aldri INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER (REVOKE er eksplisitt, så en senere standardrettighet aldri gir runtime skriverett uten at en migrasjon sier det).
GRANT SELECT ON finance_budgets TO jarvis_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON finance_budgets FROM jarvis_app;

-- Historikken kan aldri endres eller slettes (heller ikke av admin eller superbruker uten å avslå triggeren eksplisitt).
CREATE FUNCTION jarvis_finance_budgets_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append_only_table: % tillater ikke %', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER finance_budgets_append_only
  BEFORE UPDATE OR DELETE ON finance_budgets
  FOR EACH ROW EXECUTE FUNCTION jarvis_finance_budgets_append_only();
CREATE TRIGGER finance_budgets_no_truncate
  BEFORE TRUNCATE ON finance_budgets
  FOR EACH STATEMENT EXECUTE FUNCTION jarvis_finance_budgets_append_only();

-- Innsettingsvakt: versjonen MÅ være forrige + 1 pr (tenant, budsjett) (hullfri teller; to samtidige innsettinger av samme versjon: primærnøkkelen lar kun den ene vinne), og tidspunktet settes av databasen.
CREATE FUNCTION jarvis_finance_budgets_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  latest integer;
BEGIN
  SELECT COALESCE(max(b.version), 0) INTO latest FROM finance_budgets b WHERE b.tenant_id = NEW.tenant_id AND b.budget_id = NEW.budget_id;
  IF NEW.version IS DISTINCT FROM latest + 1 THEN
    RAISE EXCEPTION 'finance_budget_version_not_next: % (siste er %)', NEW.version, latest USING ERRCODE = '23514';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER finance_budgets_insert_guard
  BEFORE INSERT ON finance_budgets
  FOR EACH ROW EXECUTE FUNCTION jarvis_finance_budgets_insert_guard();
