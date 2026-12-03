-- WP-MC3 (HF3 MC-3, D-497): org-sesjon = UTVIDET `session_grants` (ingen ny `org_sessions`-tabell, ingen ny `org_id`: org = tenant, D-21). EXPAND-ONLY: to NULLABLE kolonner, ingen DEFAULT, ingen NOT NULL, ingen databehandling.
--
--  * `membership_epoch`: epoken (MC-2s `person_tenants.membership_epoch`, en server-eid teller som databasevakten øker ved hver reell endring av status/roller/grenser/vindu) som grantet ble bundet til ved utstedelsen. `SessionGrantService.verify`
--    sammenligner den med nåværende epoke (flagget `JARVIS_MC_ORG_SESSIONS`): et avvik = `grant_membership_changed`. NULL = utstedt før denne migrasjonen eller med flagget AV: valideres som før (ingen epoke-sjekk). Ingen ny teller opprettes.
--  * `policy_version`: versjonen av authority-policyen grantet ble utstedt under. MC-7 fyller den; MC-3 lagrer og sammenligner den KUN når den er satt (NULL i dag). NULL = ingen policybinding.
--
-- Klassifisering (MC-8a): `session_grants` er fortsatt ORG_OWNED (annotasjonen står i 053 og er frosset; ingen ny tabell her, så ingen `-- jarvis-class:`-linje). RLS (FORCE, tenant-policy med WITH CHECK) og GRANT er UENDRET: INGEN ny rettighet til noen rolle.
-- Ingen ny trigger, ingen ny funksjon, ingen SECURITY DEFINER (DEFINER-listen, `RLS_EXEMPT` og scope-FK-baselinen er uendret).
--
-- «Én aktiv sesjon pr person» (`sessions_one_active_per_person_idx`, 063) er ALLEREDE `(tenant_id, person_id) WHERE status = 'active'`, altså én aktiv sesjon pr person pr ORGANISASJON (org = tenant): en org-switch gir personen en egen sesjonsrad i måltenanten,
-- og kildeorganisasjonens aktive sesjon berøres aldri. INGEN endring av indeksen er derfor nødvendig (og den kan ikke endres uten å endre atferd med flagget AV). Se docs/runbooks/WPMC3_ORG_SESSIONS.md.
--
-- Rollback: forover-only. Kolonnene er nullable og ubrukte med flagget AV; eldre kode ignorerer dem. En senere «contract»-fase (fjerne dem) er en egen, bevisst pakke.

ALTER TABLE session_grants
  ADD COLUMN membership_epoch bigint,
  ADD COLUMN policy_version   integer;

-- Gyldig verdi når satt (epoken starter på 1 og øker; policyversjoner er positive heltall). Eksisterende rader (NULL) består uendret.
ALTER TABLE session_grants
  ADD CONSTRAINT session_grants_membership_epoch_ck CHECK (membership_epoch IS NULL OR membership_epoch >= 1),
  ADD CONSTRAINT session_grants_policy_version_ck CHECK (policy_version IS NULL OR policy_version >= 1);
