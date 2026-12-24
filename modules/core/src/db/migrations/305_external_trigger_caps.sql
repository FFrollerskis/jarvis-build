-- WP-SECFIX9 (R-HIGH): tak paa det eksterne parter kan utloese i Situation Engine. KUN ALTER paa to eksisterende tabeller (ingen ny tabell, ingen nye GRANT/RLS: kolonnene arver
-- tabellens GRANT og de eksisterende tenant-/rom-policyene fra 056/057). Append-only: ingen eksisterende migrasjon er endret. Forover-only; ingen data omskrives.
--
-- 1) situations: avsender-boette og bokfoering av HVOR MANGE enkeltvarsler en ekstern avsender har utloest i dag.
--    - origin_key: boetten et eksternt utloest forslag hoerer til (`contact:<id>` | `company:<id>` | `<domene>:unmatched`), satt av bro-koden for loop-typer der avsenderen styrer teksten (stoettesaker). NULL = ikke
--      avsenderstyrt (alle andre situasjoner og alle eldre rader): da gjelder ingen avsendertak, og varselteksten er uendret.
--    - inform_sent_at: vegg-klokketidspunktet (DB-klokke) da leveransen ble bokfoert; `inform_delivered_at` er fortsatt ANKERET og endres ikke. Brukes kun til doegntaket (UTC-kalenderdoegn).
--    - inform_mode: 'individual' = eget varsel, 'summary' = dekket av ETT samlevarsel (aldri stille droppet: situasjonen staar fortsatt i koeen). NULL = eldre rad.
ALTER TABLE situations
  ADD COLUMN origin_key text
    CONSTRAINT situations_origin_key_ck CHECK (origin_key IS NULL OR char_length(origin_key) BETWEEN 1 AND 200),
  ADD COLUMN inform_sent_at timestamptz,
  ADD COLUMN inform_mode text
    CONSTRAINT situations_inform_mode_ck CHECK (inform_mode IS NULL OR inform_mode IN ('individual', 'summary'));

-- 2) situation_autonomy_policies: doegntak for autonom ACT per binding (eierens egen verdi; endring krever step-up i verktoeydefinisjonen), med teller i et UTC-kalenderdoegn-vindu.
--    - max_acts_per_day: standard 10. Eksisterende bindinger faar standardverdien (en bevisst innstramming).
--    - acts_window_start: starten (UTC-midnatt) paa vinduet `acts_in_window` taeller i; et nytt doegn nullstiller telleren ved neste handling.
--    - acts_in_window: antall claim-forsoek (ACT) for bindingen i vinduet; taket sjekkes i claim-transaksjonen under domenelaasen.
--    - cap_reached_at: satt naar taket stoppet en kandidat i vinduet (nullstilles av et nytt vindu). cap_notified_window: vinduet eieren allerede er varslet om (ETT varsel per vindu, bevist mot tool_executions).
ALTER TABLE situation_autonomy_policies
  ADD COLUMN max_acts_per_day integer NOT NULL DEFAULT 10
    CONSTRAINT situation_autonomy_policies_max_acts_ck CHECK (max_acts_per_day BETWEEN 1 AND 500),
  ADD COLUMN acts_window_start timestamptz,
  ADD COLUMN acts_in_window integer NOT NULL DEFAULT 0
    CONSTRAINT situation_autonomy_policies_acts_in_window_ck CHECK (acts_in_window >= 0),
  ADD COLUMN cap_reached_at timestamptz,
  ADD COLUMN cap_notified_window timestamptz;
