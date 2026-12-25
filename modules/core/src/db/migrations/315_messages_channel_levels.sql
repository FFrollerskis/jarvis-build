-- WP-SECFIX16: nivå og kanal for samtalehistorikken.
--
-- Additivt (expand-only, ingen bryter). Kolonnene settes KUN av server-koden (`MessageStore.save`; `turn_restricted` også av `MessageStore.markTurnRestricted`), aldri av en klient, modell eller verktøy:
--  - `channel`: kanalen en melding ble skrevet på, KUN for andre kanaler enn eierflatene. `NULL` = eierflate (og alle eldre rader); andre kanaler behandler `NULL` som eierflate (fail-closed).
--  - `connector_data`: svaret bygger på data fra en tilkoblet tjeneste. Senere turer med svaret i konteksten holdes på minst PRIVATE.
--  - `turn_restricted`: raden hører til en tur på SECRET_RESTRICTED (eller et svar gitt med en slik rad i konteksten), uansett begrenset-vakten.
--
-- Tilgang (minste privilegium, RLS/tenant-isolasjon uendret): app-rollen har SELECT/INSERT på tabellen (005) og kolonne-UPDATE kun på `restricted` (140) og, herfra, `turn_restricted`: samtalemotoren merker brukerraden
-- (lagret før rutingen er kjent) når turen blir begrenset. `channel` og `connector_data` kan ikke endres. Triggeren gjør `turn_restricted` enveis, som `restricted` (140).
-- Rollback: kolonnene er additive; eldre api-kode ignorerer dem og faller da tilbake til tidligere oppførsel. Forover-kun, som alle migrasjoner.

ALTER TABLE messages
  ADD COLUMN channel text,
  ADD COLUMN connector_data boolean NOT NULL DEFAULT false,
  ADD COLUMN turn_restricted boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN messages.channel IS 'WP-SECFIX16: kanalen meldingen ble skrevet på (kun andre kanaler enn eierflatene; NULL = eierflate eller eldre rad). Settes kun ved INSERT.';
COMMENT ON COLUMN messages.connector_data IS 'WP-SECFIX16: svaret bygger på data fra en tilkoblet tjeneste (senere turer holdes på minst PRIVATE). Settes kun ved INSERT.';
COMMENT ON COLUMN messages.turn_restricted IS 'WP-SECFIX16: raden hører til en tur på SECRET_RESTRICTED (eller et svar gitt med en slik rad i konteksten), uansett begrenset-vakten. Kan bare gå fra false til true.';

CREATE FUNCTION messages_turn_restricted_monotonic() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.turn_restricted AND NOT NEW.turn_restricted THEN
    RAISE EXCEPTION 'messages_turn_restricted_monotonic: merket kan aldri fjernes';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER messages_turn_restricted_monotonic
  BEFORE UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_turn_restricted_monotonic();

GRANT UPDATE (turn_restricted) ON messages TO jarvis_app;
