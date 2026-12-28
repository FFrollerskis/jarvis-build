-- WP-SECFIX28 (D-534 b, JARVIS-141): SAMLET UTBETALINGSGRENSE i den eksisterende budsjettabellen (ingen ny tabell, ingen leverandor, ingen SDK; D-64: JARVIS_CANONICAL).
-- EXPAND-ONLY: en ny kolonne `kind` med standard 'budget' (alle eksisterende rader beholder sin betydning: org-budsjett) og en UTVIDET periode-CHECK ('day', kun for utbetalingsgrenser).
-- En utbetalingsgrense ('payout_cap') gjelder HELE org-en i en valuta (ingen BU-, leverandor- eller kategorifilter, intet mykt tak), haandheves ALLTID av koden (uavhengig av JARVIS_MC_FINANCE_ORG) og uten en
-- aktiv DAGSGRENSE i valutaen nektes hver utgaaende betaling (fail closed). Skrives bare av eierens CLI (ops/nas/finance-budget.sh); runtime har fortsatt kun SELECT.
-- Append-only-triggerne og versjonsvakten fra 178 gjelder uendret.
--
-- `last_submit_attempt_at` paa betalings-, refusjons- og capture-radene: tidspunktet for det SENESTE innsendingsforsoeket. Et ukjent utfall nuller `submitted_at` og beholder `first_submit_attempt_at`, saa uten
-- kolonnen ville et nytt forsoek etter doegnskiftet bare telle i gaarsdagens vindu. Skrives ved hver reservasjon; nulles kun naar foerste forsoek entydig ikke ble utfoert.
--
-- Rollback: forover-only. Eldre kode leser ikke `kind`: en utbetalingsgrense med period 'day' er da ulesbar for org-budsjettet (nekter i enforce, fail closed). Pensjoner grensene (retire) foer en tilbakerulling.
-- Se docs/runbooks/WPSECFIX28_PAYOUT_CAP.md.

ALTER TABLE payment_intents ADD COLUMN last_submit_attempt_at timestamptz;
ALTER TABLE stripe_refunds ADD COLUMN last_submit_attempt_at timestamptz;
ALTER TABLE vipps_captures ADD COLUMN last_submit_attempt_at timestamptz;
ALTER TABLE vipps_refunds ADD COLUMN last_submit_attempt_at timestamptz;

ALTER TABLE finance_budgets ADD COLUMN kind text NOT NULL DEFAULT 'budget';
ALTER TABLE finance_budgets ADD CONSTRAINT finance_budgets_kind_ck CHECK (kind IN ('budget', 'payout_cap'));

-- Utvidelse (aldri innsnevring) av de tillatte periodene: 'day' kommer i tillegg til de tre fra 178.
ALTER TABLE finance_budgets DROP CONSTRAINT finance_budgets_period_ck;
ALTER TABLE finance_budgets ADD CONSTRAINT finance_budgets_period_ck CHECK (period IN ('day', 'month', 'quarter', 'year'));

-- En utbetalingsgrense er alltid org-bred, uten mykt tak og paa dag eller maaned; et vanlig budsjett kan aldri vaere et dagsbudsjett. kind og period er NOT NULL, saa uttrykket er aldri NULL.
ALTER TABLE finance_budgets ADD CONSTRAINT finance_budgets_payout_cap_ck CHECK (
  (kind = 'payout_cap' AND period IN ('day', 'month') AND business_unit_id IS NULL AND provider IS NULL AND category IS NULL AND soft_limit_minor IS NULL)
  OR (kind <> 'payout_cap' AND period <> 'day')
);
