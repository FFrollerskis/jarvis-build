-- WP-SECFIX34 (D-497): utbetalingsgrensen (`payout_cap`, migrasjon 302) teller også ØKT EKSPONERING fra kortgrenser og annonsebudsjetter.
--
-- HVORFOR: en kortgrense eller et annonsebudsjett har ingen betalingsrad å summere. Denne tabellen er derfor selve posten som teller: én reservasjon pr handling, med økningen i døgnvinduet (`day_minor`) og i
-- månedsvinduet (`month_minor`) og den rammen handlingen ender i (`day_frame_minor`/`month_frame_minor`; NULL = ingen periodegrense). `finance-payout-cap`-summen leser radene sammen med betalinger og
-- refusjoner, under samme advisory-lås, med samme avslagskoder og samme revisjonsrad.
--
-- TILSTANDER: `reserved` (leverandørkallet pågår, eller prosessen døde), `unknown` (utfallet er ukjent: teller, og et nytt forsøk på samme mål gjenbruker raden), `confirmed` (utført), `released` (sikkert avslag:
-- teller ikke). En bekreftelse overstyrer en frigivelse, aldri omvendt. Ingenting slettes av runtime; `DELETE` finnes kun for erasure.
--
-- KLASSIFISERING (MC-8a): ORG_OWNED. Fire tenant-policyer (med WITH CHECK der det trengs) og en RESTRICTIVE rom-policy, FORCE RLS: en rad i et annet rom eller en annen tenant kan verken leses, skrives eller flyttes.
--
-- PERSONVERN: ingen kortnummer, mottaker, leverandørreferanse, kampanjenavn eller fritekst. `subject_id` er en kort id-streng (kort-id eller målstreng av id-er, mønsterlåst); `actor_person_id` er en
-- personpeker uten FK (raden skal aldri hindre noe annet). Erasure (`modules/erasure/src/plan.ts`) sletter radene for tenant og minneområde.
--
-- KORTPOLICYEN (nederst): tre kolonner på `card_spend_policies` (klassifiseringen der er uendret):
--   * `inflight_marker`/`inflight_expires_at`: høyst ÉN endring av et kort er i luften mot leverandøren om gangen (på tvers av api og worker, uten å holde en tilkobling under kallet). Markøren utløper, så en død prosess
--     ikke låser kortet. Frys, lukking og nødbryteren leser den aldri.
--   * `submitted_policy`: det innsendingen sender (kun beløp i minste enhet og av/på), lagret FØR leverandørkallet, så en verdi uten leverandør-ekko har et kjent grunnlag også etter et uavklart utfall (har et
--     tidligere forsøk uavklart utfall: det laveste av de to). NULL for kort sendt inn før kolonnen fantes, og for utkast etter et sikkert avslag.
--
-- Tilbakerulling: eldre kode leser ikke tabellen eller kolonnene; skjemaet kan stå urørt (forover-only; migratoren har ingen ned-migrasjoner).

-- jarvis-class: finance_payout_cap_reservations ORG_OWNED

CREATE TABLE finance_payout_cap_reservations (
  reservation_id    text        PRIMARY KEY,
  -- Rekkefølgen reservasjonene ble gjort i (brukes til «hva er nyere enn siste bekreftede»).
  seq               bigint      GENERATED ALWAYS AS IDENTITY,
  tenant_id         text        NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id   text        NOT NULL,
  subject_kind      text        NOT NULL,
  subject_id        text        NOT NULL,
  tool_id           text        NOT NULL,
  action            text        NOT NULL,
  currency          text        NOT NULL,
  day_minor         bigint      NOT NULL,
  month_minor       bigint      NOT NULL,
  day_frame_minor   bigint,
  month_frame_minor bigint,
  state             text        NOT NULL DEFAULT 'reserved',
  actor_person_id   text,
  session_id        text,
  -- Når handlingen ble reservert: dette er tidspunktet summen bruker (UTC-døgn og -måned).
  reserved_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at       timestamptz,
  CONSTRAINT finance_payout_cap_res_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'health', 'home', 'guest', 'shared')),
  CONSTRAINT finance_payout_cap_res_kind_ck CHECK (subject_kind IN ('card', 'ad_budget')),
  CONSTRAINT finance_payout_cap_res_subject_ck CHECK (subject_id ~ '^[A-Za-z0-9:_.-]{1,200}$'),
  CONSTRAINT finance_payout_cap_res_tool_ck CHECK (tool_id ~ '^[a-z][a-z0-9_]{0,63}$' AND action ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT finance_payout_cap_res_currency_ck CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT finance_payout_cap_res_amount_ck CHECK (
    day_minor >= 0 AND month_minor >= 0 AND (day_frame_minor IS NULL OR day_frame_minor >= 0) AND (month_frame_minor IS NULL OR month_frame_minor >= 0)
  ),
  CONSTRAINT finance_payout_cap_res_state_ck CHECK (state IN ('reserved', 'unknown', 'confirmed', 'released')),
  CONSTRAINT finance_payout_cap_res_resolved_ck CHECK ((state = 'reserved') = (resolved_at IS NULL)),
  CONSTRAINT finance_payout_cap_res_actor_ck CHECK (actor_person_id IS NULL OR length(actor_person_id) <= 200),
  CONSTRAINT finance_payout_cap_res_session_ck CHECK (session_id IS NULL OR length(session_id) <= 200)
);

CREATE INDEX finance_payout_cap_res_window_idx ON finance_payout_cap_reservations (tenant_id, currency, reserved_at);
CREATE INDEX finance_payout_cap_res_subject_idx ON finance_payout_cap_reservations (tenant_id, subject_kind, subject_id, seq);

ALTER TABLE finance_payout_cap_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_payout_cap_reservations FORCE ROW LEVEL SECURITY;

CREATE POLICY finance_payout_cap_res_tenant_select ON finance_payout_cap_reservations FOR SELECT
  USING (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY finance_payout_cap_res_tenant_insert ON finance_payout_cap_reservations FOR INSERT
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY finance_payout_cap_res_tenant_update ON finance_payout_cap_reservations FOR UPDATE
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY finance_payout_cap_res_tenant_delete ON finance_payout_cap_reservations FOR DELETE
  USING (tenant_id = current_setting('jarvis.tenant_id', true));

CREATE POLICY finance_payout_cap_res_space ON finance_payout_cap_reservations AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

GRANT SELECT, INSERT, UPDATE, DELETE ON finance_payout_cap_reservations TO jarvis_app;

ALTER TABLE card_spend_policies
  ADD COLUMN inflight_marker text,
  ADD COLUMN inflight_expires_at timestamptz,
  ADD COLUMN submitted_policy jsonb,
  ADD CONSTRAINT card_spend_policies_inflight_ck CHECK ((inflight_marker IS NULL) = (inflight_expires_at IS NULL) AND (inflight_marker IS NULL OR inflight_marker ~ '^inflight-[0-9a-f-]{1,40}$')),
  ADD CONSTRAINT card_spend_policies_submitted_ck CHECK (submitted_policy IS NULL OR jsonb_typeof(submitted_policy) = 'object');
