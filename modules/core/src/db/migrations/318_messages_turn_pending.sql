-- WP-SECFIX21: en brukerrad merkes «ikke ferdig avgjort» til turen den hører til er ferdig.
--
-- Additivt (expand-only, ingen bryter). `turn_pending` settes ved INSERT av samtalemotorens brukermelding (`MessageStore.save`) og settes tilbake til false av `MessageStore.settleTurn` når turen er avgjort.
-- Andre kanaler enn eierflatene behandler en slik rad som begrenset. Eierflatene er uendret. Avbrytes turen eller prosessen, blir merket stående.
-- `unsettled_context` settes ved INSERT av et assistentsvar som har hatt en annen turs uferdige rad i konteksten. Andre kanaler behandler raden som begrenset, men merket arves ikke av senere svar (i motsetning til `turn_restricted`).
--
-- Tilgang (minste privilegium, RLS/tenant-isolasjon uendret): app-rollen får kolonne-UPDATE på `turn_pending` i tillegg til `restricted` (140) og `turn_restricted` (315). Triggeren gjør `turn_pending` enveis (true -> false).
-- `unsettled_context` kan app-rollen ikke endre etter INSERT.
-- Rollback: kolonnene er additive; eldre api-kode ignorerer dem og lar nye rader stå på false, som før. Forover-kun, som alle migrasjoner.

ALTER TABLE messages
  ADD COLUMN turn_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN unsettled_context boolean NOT NULL DEFAULT false;

ALTER TABLE messages
  ADD CONSTRAINT messages_turn_pending_user_only CHECK (NOT turn_pending OR role = 'user'),
  ADD CONSTRAINT messages_unsettled_context_assistant_only CHECK (NOT unsettled_context OR role = 'assistant');

COMMENT ON COLUMN messages.turn_pending IS 'WP-SECFIX21: turen brukerraden hører til er ikke ferdig avgjort (eller ble avbrutt før den var det). Settes kun ved INSERT og kan bare gå fra true til false.';
COMMENT ON COLUMN messages.unsettled_context IS 'WP-SECFIX21: svaret hadde en annen turs uferdige rad i konteksten. Vises ikke på andre kanaler enn eierflatene; arves ikke av senere svar. Settes kun ved INSERT.';

CREATE FUNCTION messages_turn_pending_monotonic() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.turn_pending AND NOT OLD.turn_pending THEN
    RAISE EXCEPTION 'messages_turn_pending_monotonic: merket kan aldri settes på en lagret rad';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER messages_turn_pending_monotonic
  BEFORE UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_turn_pending_monotonic();

GRANT UPDATE (turn_pending) ON messages TO jarvis_app;
