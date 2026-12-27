-- WP-SECFIX25: sporet som går foran en effekt. Hver skrivende verktøyhandling (klasse B, C og D) reserverer en ledger-rad FØR leverandørkallet, med eller uten idempotensnøkkel, og raden sier hvem og hvor.
--
-- Additivt (expand-only, ingen bryter):
--  - `actor_person_id`, `actor_session_id`, `actor_kind` (`person` eller `system`), `task_id`, `trace_id`: stemples av en trigger fra transaksjonslokale innstillinger (`jarvis.ledger_*`, samme mønster som enhetstillits-historikken i 163) ved
--    reservasjonen og ved re-arm (`failed` -> `reserved`, en NY utførelse). Setningene gatewayen kjører mot ledgeren er uendret for rader med kallers nøkkel. Appen har ingen UPDATE-rett på kolonnene, så sporet kan ikke skrives om etterpå.
--  - `keyless_fingerprint`: satt KUN for en rad uten kallers nøkkel (`idempotency_key` er da en generert `keyless:<uuid>`). Avtrykket (SHA-256 av verktøy, handling, tenant, person og parametre) gjør at en LIK skriving ikke kan utføres
--    så lenge forrige forsøk mangler et ført utfall (`reserved`: pågår, eller ferdigstillingen feilet; `unknown_outcome`: det samme etter utløpssveipet). Sikkerhetsbrytere, hemmelighetsskrivinger og kall med domenenøkkel får aldri avtrykk.
--  - `keyless_block_unverified`: settes når en gjentakelse kan gi en NY effekt (ikke idempotent hos leverandøren) OG eieren har en vei til å avklare (`JARVIS_TOOL_LEDGER_RECONCILE` på ved reservasjonen). Da blokkerer også et ført, men
--    ubekreftet utfall (`unverified`/`needs_resolution`). En avgjort rad (`succeeded`/`failed`) blokkerer ingenting, og avtrykket fjernes fra den (dataminimering).
-- Uten avstemmingen (flagg av) har eieren ingen vei til å avklare, så gatewayen slipper avtrykket fra en rad eldre enn definisjonens vindu (minst 10 minutter) når samme skriving kommer igjen (statusen står). Appen får derfor UPDATE på KUN
-- avtrykket, og triggeren `tool_executions_fingerprint_guard` tillater bare å fjerne det, og aldri fra en rad yngre enn 10 minutter (samme gulv som reservasjonens i 154). Et lengre vindu enn gulvet håndheves av gatewayen.
-- Rollback: eldre kode ignorerer kolonnene. Forover-kun, som alle migrasjoner.

ALTER TABLE tool_executions
  ADD COLUMN actor_person_id       text,
  ADD COLUMN actor_session_id      text,
  ADD COLUMN actor_kind            text,
  ADD COLUMN task_id               text,
  ADD COLUMN trace_id              text,
  ADD COLUMN keyless_fingerprint   text,
  ADD COLUMN keyless_block_unverified boolean NOT NULL DEFAULT false;

ALTER TABLE tool_executions
  ADD CONSTRAINT tool_executions_actor_kind_ck CHECK (actor_kind IS NULL OR actor_kind IN ('person', 'system')),
  ADD CONSTRAINT tool_executions_keyless_fingerprint_ck CHECK (keyless_fingerprint IS NULL OR keyless_fingerprint ~ '^[0-9a-f]{64}$');

-- Høyst ÉN blokkerende skriving per avtrykk: databasen håndhever det atomisk, uten lås over leverandørkallet. Predikatet er det samme som gatewayen leser den blokkerende raden med (`ledger-trail.ts`).
CREATE UNIQUE INDEX tool_executions_keyless_open_uidx ON tool_executions (tenant_id, keyless_fingerprint)
  WHERE keyless_fingerprint IS NOT NULL AND (status IN ('reserved', 'unknown_outcome') OR (keyless_block_unverified AND status IN ('unverified', 'needs_resolution')));

-- Låst `search_path` i funksjonens egen header (WP-SHADOW1).
CREATE FUNCTION jarvis_tool_executions_trail_stamp() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.actor_person_id  := coalesce(nullif(current_setting('jarvis.ledger_actor_person', true), ''), NEW.actor_person_id);
    NEW.actor_session_id := coalesce(nullif(current_setting('jarvis.ledger_actor_session', true), ''), NEW.actor_session_id);
    NEW.actor_kind       := coalesce(nullif(current_setting('jarvis.ledger_actor_kind', true), ''), NEW.actor_kind);
    NEW.task_id          := coalesce(nullif(current_setting('jarvis.ledger_task_id', true), ''), NEW.task_id);
    NEW.trace_id         := coalesce(nullif(current_setting('jarvis.ledger_trace_id', true), ''), NEW.trace_id);
  ELSE
    -- Re-arm er en ny utførelse: den nye utførelsens avsender erstatter den gamle.
    NEW.actor_person_id  := nullif(current_setting('jarvis.ledger_actor_person', true), '');
    NEW.actor_session_id := nullif(current_setting('jarvis.ledger_actor_session', true), '');
    NEW.actor_kind       := nullif(current_setting('jarvis.ledger_actor_kind', true), '');
    NEW.task_id          := nullif(current_setting('jarvis.ledger_task_id', true), '');
    NEW.trace_id         := nullif(current_setting('jarvis.ledger_trace_id', true), '');
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tool_executions_trail_stamp_insert
  BEFORE INSERT ON tool_executions
  FOR EACH ROW EXECUTE FUNCTION jarvis_tool_executions_trail_stamp();

CREATE TRIGGER tool_executions_trail_stamp_rearm
  BEFORE UPDATE OF status ON tool_executions
  FOR EACH ROW WHEN (OLD.status = 'failed' AND NEW.status = 'reserved') EXECUTE FUNCTION jarvis_tool_executions_trail_stamp();

-- Avtrykket beholdes bare så lenge raden faktisk hindrer en lik skriving (samme predikat som indeksen): det er et usaltet SHA-256 av parametrene og skal ikke ligge igjen på avgjorte rader.
CREATE FUNCTION jarvis_tool_executions_fingerprint_release() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT (NEW.status IN ('reserved', 'unknown_outcome') OR (NEW.keyless_block_unverified AND NEW.status IN ('unverified', 'needs_resolution'))) THEN
    NEW.keyless_fingerprint := NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tool_executions_fingerprint_release
  BEFORE UPDATE OF status ON tool_executions
  FOR EACH ROW WHEN (NEW.keyless_fingerprint IS NOT NULL) EXECUTE FUNCTION jarvis_tool_executions_fingerprint_release();

GRANT UPDATE (keyless_fingerprint) ON tool_executions TO jarvis_app;

CREATE FUNCTION jarvis_tool_executions_fingerprint_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.keyless_fingerprint IS DISTINCT FROM OLD.keyless_fingerprint
     AND (NEW.keyless_fingerprint IS NOT NULL OR OLD.executed_at > now() - interval '10 minutes') THEN
    RAISE EXCEPTION 'tool_executions_fingerprint_immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

-- `UPDATE OF` gjelder setninger som SELV setter kolonnen; triggeren over (en statusendring) berøres ikke.
CREATE TRIGGER tool_executions_fingerprint_guard
  BEFORE UPDATE OF keyless_fingerprint ON tool_executions
  FOR EACH ROW EXECUTE FUNCTION jarvis_tool_executions_fingerprint_guard();
