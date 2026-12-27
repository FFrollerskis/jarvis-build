-- WP-SECFIX21: en brukerrad merkes «ikke ferdig avgjort» til turen den hører til er ferdig.
--
-- Additivt (expand-only, ingen bryter). `turn_pending` settes ved INSERT av samtalemotorens brukermelding (`MessageStore.save`) og settes tilbake til false av `MessageStore.settleTurn` når turen er avgjort.
-- Andre kanaler enn eierflatene behandler en slik rad som begrenset. Eierflatene er uendret. Avbrytes turen eller prosessen, blir merket stående.
--
-- Tilgang (minste privilegium, RLS/tenant-isolasjon uendret): app-rollen får kolonne-UPDATE på `turn_pending` i tillegg til `restricted` (140) og `turn_restricted` (315). Triggeren gjør merket enveis (true -> false).
-- Rollback: kolonnen er additiv; eldre api-kode ignorerer den og lar nye rader stå på false, som før. Forover-kun, som alle migrasjoner.

ALTER TABLE messages
  ADD COLUMN turn_pending boolean NOT NULL DEFAULT false;

ALTER TABLE messages
  ADD CONSTRAINT messages_turn_pending_user_only CHECK (NOT turn_pending OR role = 'user');

COMMENT ON COLUMN messages.turn_pending IS 'WP-SECFIX21: turen brukerraden hører til er ikke ferdig avgjort (eller ble avbrutt før den var det). Settes kun ved INSERT og kan bare gå fra true til false.';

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
