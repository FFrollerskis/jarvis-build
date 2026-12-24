-- WP-SECFIX5 (F3-3, F9-1; P1, P2, P10): proveniens på samtalens meldingsrad - taint og «talt» overlever turgrensen.
--
-- Problem: taint (`TurnTaint`) levde kun i minnet i ÉN tur. Lasten et verktøy hentet fra ubetrodd innhold (e-post, web, støtte-/jobbresultat) kunne derfor
-- stå i assistentens svar og komme tilbake som HISTORIKK i neste tur uten at noen merking fulgte med: i neste tur startet taint rent, og handlinger som krever
-- bekreftelse bare i en tainted tur (f.eks. delegering til en bakgrunnsjobb) gikk igjennom. Det samme gjaldt jobbleveringer (jobbresultatet er verktøyoutput, men lagres
-- som en vanlig assistentmelding) og samtaleuttrekket til minnet, som leser de siste turene. Talt tekst (mikrofonen står åpen; en enhet er ikke en taler) var heller
-- ikke skilt fra tekst eieren selv skrev.
--
-- Løsning (additiv, expand-only; ingen bryter - kontrollen er alltid på): tre kolonner på `messages`.
--   `tainted`       - raden ble til i en tur som var tainted (assistentsvar fra en tainted tur; jobbleveringer ALLTID, innholdet er verktøyoutput).
--   `taint_sources` - hvilke kilder som taintet turen: verktøy-id-er (`<tjeneste>.<handling>`) eller `input:voice`. ALDRI rå tekst (formen sjekkes i `MessageStore.save`).
--   `spoken`        - raden kommer fra talekanalen (`identity.channel = 'voice'`): IKKE eier-skrevet tekst (en bevist enhet er ikke en bevist taler).
-- Samtalemotoren leser merkene når historikken bygges: en merket rad i historikken som sendes til modellen gjør NESTE tur tainted (`history_taint:<kilde>`), og uttrekket til
-- minnet får aldri assistentturer fra merkede rader som kontekst. Gamle rader og alle umerkede turer er `false`/`{}` (som før).
--
-- Tilgang (minste privilegium, RLS/tenant-isolasjon uendret): app-rollen har SELECT/INSERT på `messages` (005) og kolonne-UPDATE kun på `restricted` (140). De nye kolonnene settes KUN ved INSERT og
-- kan ALDRI endres av app-rollen (ingen UPDATE-rettighet): et merke kan ikke fjernes av en feil i appen. `FORCE ROW LEVEL SECURITY` og `messages_tenant_isolation` (005) gjelder uendret.
-- Rollback: kolonnene er additive; eldre api-kode ignorerer dem (men taint overlever da ikke turgrensen). Forover-kun, som alle migrasjoner.

ALTER TABLE messages
  ADD COLUMN tainted boolean NOT NULL DEFAULT false,
  ADD COLUMN taint_sources text[] NOT NULL DEFAULT '{}',
  ADD COLUMN spoken boolean NOT NULL DEFAULT false;

-- Kilder uten merke er meningsløst (en rad med kilder er alltid tainted), og listen er avgrenset (en tur taintes av få verktøy; taket hindrer en feil i å lagre en uendelig liste).
ALTER TABLE messages
  ADD CONSTRAINT messages_taint_sources_need_taint CHECK (cardinality(taint_sources) = 0 OR tainted),
  ADD CONSTRAINT messages_taint_sources_bounded CHECK (cardinality(taint_sources) <= 16);

-- Hentes hver tur sammen med historikken (alt per sesjon) - ingen egen indeks nødvendig; `messages` har allerede sesjonsindeksen fra 005.
COMMENT ON COLUMN messages.tainted IS 'WP-SECFIX5: raden ble til i en tur tainted av ubetrodd innhold (jobbleveringer alltid). Settes kun ved INSERT.';
COMMENT ON COLUMN messages.taint_sources IS 'WP-SECFIX5: verktøy-id-er (tjeneste.handling) eller input:voice som taintet turen. Aldri rå tekst.';
COMMENT ON COLUMN messages.spoken IS 'WP-SECFIX5: raden kommer fra talekanalen - ikke eier-skrevet tekst (en enhet er ikke en taler).';
