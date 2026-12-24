-- WP-SECFIX5b: eierens «ny samtale» - en deterministisk kontekstgrense på meldingsraden.
--
-- Problem: taint-arven fra historikken (migrasjon 304) er klistrende i vinduet: én merket rad blant de siste 20 gjør hver senere modelltur tainted, til den har glidd ut. Eieren trenger en måte å starte på nytt uten å slette noe.
--
-- Løsning (additiv, expand-only; ingen bryter): `messages.context_reset` merker KOMMANDORADEN. `MessageStore.history()` (all kontekstbygging går gjennom den) tar kun rader ETTER den nyeste grensen i sesjonen, og
-- kommandoraden selv regnes ikke med. Ingenting slettes eller endres: eksport og innsyn leser alle rader som før. Grensen er ikke et personvern- eller sletteverktøy, og den løfter ingen låser (begrenset data forblir begrenset).
--
-- Hvem setter den: kun samtalemotoren, kun når teksten er skrevet av eieren (`message_origin = owner_typed`) og er nøyaktig kommandoen. Ingen verktøy, rute eller modell setter den.
-- Databasen begrenser formen: en grense er alltid en `user`-rad som verken er talt eller merket.
--
-- Tilgang (minste privilegium, RLS/tenant-isolasjon uendret): app-rollen har SELECT/INSERT (005), kolonne-UPDATE kun på `restricted` (140) og DELETE på tabellen (018, for sletteveiene). `context_reset` settes KUN ved INSERT og kan ikke
-- endres av app-rollen. En SLETTET kommandorad fjerner derimot grensen (sletteveiene sletter hele sesjoner, ingen kodevei sletter enkeltmeldinger).
-- Rollback: kolonnen er additiv; eldre api-kode ignorerer den og tar da med rader før grensen igjen (taint-merkene gjelder uansett). Forover-kun, som alle migrasjoner.

ALTER TABLE messages
  ADD COLUMN context_reset boolean NOT NULL DEFAULT false;

ALTER TABLE messages
  ADD CONSTRAINT messages_context_reset_owner_typed CHECK (NOT context_reset OR (role = 'user' AND NOT spoken AND NOT tainted));

-- Den nyeste grensen slås opp hver gang historikken leses. Delindeks: nesten ingen rader er grenser.
CREATE INDEX messages_context_reset_idx ON messages (tenant_id, session_id, created_at DESC, message_id DESC) WHERE context_reset;

COMMENT ON COLUMN messages.context_reset IS 'WP-SECFIX5b: eierens «ny samtale». Historikk og kontekst leser kun rader etter den nyeste grensen i sesjonen. Settes kun ved INSERT.';
