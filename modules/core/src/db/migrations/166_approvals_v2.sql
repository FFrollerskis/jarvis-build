-- WP-MC7 (HF3 MC-7, D-497): GODKJENNING v2 - bindingen lagres også i databasen (enkeltbruk). EXPAND-ONLY (forover-only): kun nullable kolonner og CHECK-er på `approvals`; ingen DROP/RENAME/TRUNCATE/DELETE, ingen endring av eksisterende
-- rader, ingen endring av rettigheter, RLS eller primærnøkkel. `nonce` er fortsatt PRIMARY KEY: én engangs-ID kan brukes ÉN gang uansett kontraktsversjon og tenant (en v1- og en v2-godkjenning kan aldri dele nonce).
--
-- HVA: en v2-rad bærer det den signerte godkjenningen var bundet til: kontraktsversjon (alltid 2), `policy_version` (0 = implisitt kode-standard), `request_digest` (SAMME T1-digest som verktøy-ledgeren), beløp i minste enhet + valuta + normalisert mål
-- (null når handlingen ikke har dem), og godkjennerens medlemskapsepoke (MC-2) slik den var da engangs-ID-en ble forbrukt (bevis for revisjon; selve kontrollen skjer i samme setning som innsettingen). Parametrene lagres IKKE for v2 (`parameters` er `{}`):
-- digestene binder dem uten at verdier (som kan være sensitive) havner i tabellen.
-- v1-rader og v1-koden er uendret: de nye kolonnene er NULL, og INSERT-setningen til v1 er ordrett lik main (kolonnene har ingen standardverdi). `approvals_v2_binding_ck` er UTTØMMENDE og NULL-sikker: en rad er enten en ren v1-rad (ALLE sju kolonner NULL) eller en komplett
-- v2-rad (`contract_version` = 2 og `policy_version`, `request_digest` og `approver_epoch` satt; beløp, valuta og mål er valgfrie, men beløp og valuta kommer alltid sammen). Alt annet avvises, også `contract_version` NULL med noen v2-kolonne satt: en CHECK består også når uttrykket er
-- NULL (ikke bare TRUE), så hvert ledd er bygget av `IS NULL`/`IS NOT NULL` og aldri av en sammenligning mot en mulig NULL alene. Fiks-runde 1 (A-F1): første utgave brukte `contract_version = 2` uten `IS NOT NULL`, og slapp igjennom en tvetydig rad.
--
-- Klassifisering (MC8a): `approvals` er en eksisterende ORG_OWNED-tabell (ingen ny tabell, ingen ny annotasjon). Ingen ny funksjon eller trigger (ingen endring av SHADOW1-flaten).
--
-- Rollback: forover-only. Kolonnene kan stå urørt (eldre kode ignorerer dem), og flagget settes tilbake til `off`. Se docs/runbooks/WPMC7_AUTHORITY_V2.md.

ALTER TABLE approvals
  ADD COLUMN contract_version smallint,
  ADD COLUMN policy_version   integer,
  ADD COLUMN request_digest   text,
  ADD COLUMN amount_minor     bigint,
  ADD COLUMN currency         text,
  ADD COLUMN target           text,
  ADD COLUMN approver_epoch   bigint;

ALTER TABLE approvals
  ADD CONSTRAINT approvals_contract_version_ck CHECK (contract_version IS NULL OR contract_version = 2),
  -- Enten en ren v1-rad (alle v2-kolonnene NULL) eller en komplett v2-rad: kontraktsversjon, policyversjon, digest og epoke er påkrevd. `contract_version IS NOT NULL AND contract_version = 2`: uten `IS NOT NULL` ble leddet NULL (ikke FALSE) for en rad uten
  -- kontraktsversjon, og `FALSE OR NULL` består en CHECK.
  ADD CONSTRAINT approvals_v2_binding_ck CHECK (
    (contract_version IS NULL AND policy_version IS NULL AND request_digest IS NULL AND amount_minor IS NULL AND currency IS NULL AND target IS NULL AND approver_epoch IS NULL)
    OR (contract_version IS NOT NULL AND contract_version = 2 AND policy_version IS NOT NULL AND request_digest IS NOT NULL AND approver_epoch IS NOT NULL)),
  ADD CONSTRAINT approvals_v2_policy_version_ck CHECK (policy_version IS NULL OR policy_version >= 0),
  ADD CONSTRAINT approvals_v2_request_digest_ck CHECK (request_digest IS NULL OR request_digest ~ '^[0-9a-f]{64}$'),
  -- Beløp og valuta kommer alltid sammen; beløpet er et ikke-negativt heltall i minste enhet.
  ADD CONSTRAINT approvals_v2_amount_ck CHECK ((amount_minor IS NULL) = (currency IS NULL) AND (amount_minor IS NULL OR amount_minor >= 0) AND (currency IS NULL OR currency ~ '^[A-Z]{3}$')),
  ADD CONSTRAINT approvals_v2_target_ck CHECK (target IS NULL OR target ~ '^[A-Za-z0-9][A-Za-z0-9:_./+=@-]{0,254}$'),
  ADD CONSTRAINT approvals_v2_epoch_ck CHECK (approver_epoch IS NULL OR approver_epoch >= 1);
