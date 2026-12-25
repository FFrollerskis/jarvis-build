-- WP-SECFIX16: nivå og kanal for samtalehistorikken.
--
-- Additivt (expand-only, ingen bryter). Kolonnene settes KUN ved INSERT av server-koden (`MessageStore.save`), aldri av en klient, modell eller verktøy:
--  - `channel`: kanalen en melding ble skrevet på, KUN for andre kanaler enn eierflatene. `NULL` = eierflate (og alle eldre rader); andre kanaler behandler `NULL` som eierflate (fail-closed).
--  - `connector_data`: svaret bygger på data fra en tilkoblet tjeneste. Senere turer med svaret i konteksten holdes på minst PRIVATE.
--  - `turn_restricted`: svaret ble til i en tur på SECRET_RESTRICTED, uansett begrenset-vakten.
--
-- Tilgang (minste privilegium, RLS/tenant-isolasjon uendret): app-rollen har SELECT/INSERT på tabellen (005) og kolonne-UPDATE kun på `restricted` (140), så de nye kolonnene kan ikke endres av app-rollen.
-- Rollback: kolonnene er additive; eldre api-kode ignorerer dem og faller da tilbake til tidligere oppførsel. Forover-kun, som alle migrasjoner.

ALTER TABLE messages
  ADD COLUMN channel text,
  ADD COLUMN connector_data boolean NOT NULL DEFAULT false,
  ADD COLUMN turn_restricted boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN messages.channel IS 'WP-SECFIX16: kanalen meldingen ble skrevet på (kun andre kanaler enn eierflatene; NULL = eierflate eller eldre rad). Settes kun ved INSERT.';
COMMENT ON COLUMN messages.connector_data IS 'WP-SECFIX16: svaret bygger på data fra en tilkoblet tjeneste (senere turer holdes på minst PRIVATE). Settes kun ved INSERT.';
COMMENT ON COLUMN messages.turn_restricted IS 'WP-SECFIX16: svaret ble til i en tur på SECRET_RESTRICTED, uansett begrenset-vakten. Settes kun ved INSERT.';
