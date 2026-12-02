-- WP-DX1a (HF6 s.15 / D-CI-02, H6-CI27, H6-DX02..DX09): EVENTENVELOPE V2 OG POSTGRES-UTBOKS paa den EKSISTERENDE hendelsesloggen `events` (ingen kopi, ingen ny meldingsmotor, CANONICAL s.1.2).
--
-- EXPAND-ONLY, append-only. Alle nye kolonner paa `events` er NULLABLE (v1-rader og `EventWriter.append` er uendret: de nye kolonnene blir NULL) bortsett fra de to leveringskolonnene `seq` og `tx_id`, som
-- databasen fyller selv. Ingen eksisterende rad endres og ingen eksisterende kode maa endres: eldre kode ignorerer kolonnene. Den append-only utloeseren (`forbid_mutation`, 002) er BEFORE UPDATE OR DELETE
-- paa rad-nivaa og utloeses ikke av ALTER TABLE (heller ikke av omskrivingen identitetskolonnen krever); bevist mot ekte Postgres 16 i `modules/core/test/dx1-migration-250.test.ts`.
--
-- LEVERINGSREKKEFOELGE (pull med per-konsument-markoer, ingen LISTEN/NOTIFY):
--   * `seq bigint GENERATED ALWAYS AS IDENTITY` er rekkefoelgen RADEN FIKK sitt nummer i - IKKE rekkefoelgen den ble synlig i (en transaksjon som tok et lavt nummer kan committe sist). En ren seq-markoer hopper derfor over rader.
--   * `tx_id xid8` er innsettende transaksjons-ID. En konsument leser KUN rader med `tx_id < pg_snapshot_xmin(pg_current_snapshot())` (alle lavere transaksjoner er ferdige: committet eller avbrutt, ingen nye rader kan dukke
--     opp under horisonten) i (tx_id, seq)-rekkefoelge. Dermed tapes aldri en rad; en langvarig aapen transaksjon holder horisonten tilbake (forsinket levering, aldri tap).
--   * `tx_id` STEMPLES av en BEFORE INSERT-utloeser (`events_stamp_tx_trg`): ingen skriver (heller ikke runtime-rollen) kan sette en egen `tx_id` og dermed skjule en hendelse for konsumentene eller omorganisere leveringen.
--     RESTORE: utloeseren hjelper IKKE mot at xid-telleren nullstilles i en ny klynge. En FULL restore (`pg_dump -Fc` av hele databasen -> `pg_restore` inn i en TOM database, slik ops/backup gjoer det) oppretter utloeserne
--     ETTER dataene (post-data), saa COPY utloeser den ikke: `tx_id` og markoerenes `last_tx` BEVARES ordrett fra kildeklyngen, og er de hoeyere enn den nye klyngens xid-teller, ligger de i fremtiden. Kun en `--data-only`-restore inn i et
--     ferdig migrert skjema (utloeseren finnes under COPY) gir restaurerte rader restore-transaksjonens xid. `consume` oppdager begge tilfellene (en rad eller markoer med xid >= `pg_snapshot_xmax`) og feiler LUKKET (`xid_horizon_regression`):
--     levering staar til operatoeren har normalisert RADENE (superbruker, FOER produsentene startes: obligatorisk) og satt om MARKOERENE (oppskriftene i runbooken; ingenting av dette skjer automatisk). `seq` er globalt unik
--     (`events_seq_key`) saa en normalisering aldri kan gi to rader samme noekkel.
--
-- v2-KOLONNENE (alle NULL for en v1-rad; CHECK `events_envelope_v2_ck` binder dem sammen: enten ALLE v2-felt er NULL, eller `envelope_version = 2` og alle paakrevde v2-felt er gyldige): envelope_version, trace_id,
-- span_id, parent_span_id (W3C-ID-er), observed_at, payload_schema_version, actor_ref, payload_ref (scoped ref; `payload` er da `{}`), causal_parent_event_id (svak peker: ingen FK, en forelder kan komme senere),
-- memory_space_id (etikett; ingen RLS paa rom ennaa), component_id, content_digest (sha256 over innholdet: samme `idempotency_key` med annet digest er en konflikt, ikke et stille duplikat).
--
-- Ny tabell `event_consumer_cursors`: en rad per (tenant, konsument) med posisjon (`last_tx`, `last_seq`) og feiltilstand (`blocked_event_id`, `attempts`). Tenant-eid, RLS FORCE, ett FOR ALL-policy med WITH CHECK;
-- `jarvis_app` faar kun SELECT/INSERT/UPDATE (ingen DELETE/TRUNCATE).
--
-- Rollback: forover-only (migratoren har ingen ned-migrasjoner). Kolonnene og tabellen kan staa urort ved tilbakerulling av koden (ingenting leser dem uten `appendEventV2`/`consume`, som ikke er koblet til noen kjoeretid).

-- jarvis-class: event_consumer_cursors ORG_OWNED

-- Laasetimeout: ALTER TABLE paa `events` tar ACCESS EXCLUSIVE og skriver om tabellen (identitetskolonnen). Venter den paa en aapen transaksjon, staar ALLE skrivere bak den. `SET LOCAL` gjelder kun migratorens transaksjon
-- (BEGIN ... COMMIT per fil): etter 10 s feiler migrasjonen i stedet for aa blokkere, og kan kjoeres paa nytt. (Utenfor en transaksjon, f.eks. `psql -f` uten `-1`, har setningen ingen effekt.)
SET LOCAL lock_timeout = '10s';

ALTER TABLE events
  ADD COLUMN envelope_version smallint,
  ADD COLUMN trace_id text,
  ADD COLUMN span_id text,
  ADD COLUMN parent_span_id text,
  ADD COLUMN observed_at timestamptz,
  ADD COLUMN payload_schema_version text,
  ADD COLUMN actor_ref text,
  ADD COLUMN payload_ref jsonb,
  ADD COLUMN causal_parent_event_id uuid,
  ADD COLUMN memory_space_id text,
  ADD COLUMN component_id text,
  ADD COLUMN content_digest text,
  ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY,
  ADD COLUMN tx_id xid8 NOT NULL DEFAULT pg_current_xact_id();

-- Alt-eller-ingenting: en v1-rad har INGEN v2-felt; en v2-rad har alle de paakrevde, gyldige. Regulaere uttrykk er forankret med ^ og $.
-- NB (SQL trevertslogikk): en CHECK som evalueres til NULL (ukjent) SLIPPER GJENNOM. Derfor er v2-grenen pakket i COALESCE(..., false): en manglende paakrevd kolonne gir NULL i uttrykket og skal
-- avvises, ikke godtas (et delvis utfylt v2-sett uten envelope_version eller uten trace_id passerte i en foerste versjon; bevist og rettet i dx1-migration-250.test.ts).
ALTER TABLE events
  ADD CONSTRAINT events_envelope_v2_ck CHECK (
    (
      envelope_version IS NULL
      AND trace_id IS NULL AND span_id IS NULL AND parent_span_id IS NULL AND observed_at IS NULL
      AND payload_schema_version IS NULL AND actor_ref IS NULL AND payload_ref IS NULL
      AND causal_parent_event_id IS NULL AND memory_space_id IS NULL AND component_id IS NULL AND content_digest IS NULL
    )
    OR
    COALESCE(
      (
        envelope_version = 2
        AND trace_id ~ '^[0-9a-f]{32}$' AND trace_id <> repeat('0', 32)
        AND span_id ~ '^[0-9a-f]{16}$' AND span_id <> repeat('0', 16)
        AND (parent_span_id IS NULL OR (parent_span_id ~ '^[0-9a-f]{16}$' AND parent_span_id <> repeat('0', 16) AND parent_span_id <> span_id))
        AND observed_at IS NOT NULL
        AND payload_schema_version ~ '^(0|[1-9][0-9]{0,5})[.](0|[1-9][0-9]{0,5})[.](0|[1-9][0-9]{0,5})$'
        AND actor_ref ~ '^(user|service|device):[A-Za-z0-9._-]{1,128}$'
        AND component_id ~ '^[a-z][a-z0-9]*([.][a-z][a-z0-9]*(-[a-z0-9]+)*)+$' AND length(component_id) <= 64
        AND (memory_space_id IS NULL OR memory_space_id IN ('personal', 'business', 'project', 'health', 'home', 'guest', 'shared'))
        AND content_digest ~ '^[0-9a-f]{64}$'
        AND (causal_parent_event_id IS NULL OR causal_parent_event_id <> event_id)
        AND (payload_ref IS NULL OR (jsonb_typeof(payload_ref) = 'object' AND payload = '{}'::jsonb))
      ),
      false
    )
  );

-- `seq` er globalt unik (ogsaa en verdi satt med OVERRIDING SYSTEM VALUE kan ikke kollidere): en restore der `tx_id` normaliseres til restore-transaksjonen kan dermed aldri gi to rader med samme leveringsnoekkel.
CREATE UNIQUE INDEX events_seq_key ON events (seq);

-- Leveringsindeksen: (tenant, tx_id, seq) er indeksen konsumenten bruker (rad-sammenligning (tx_id, seq) > markoer, og horisont-vakten for en xid fra fremtiden).
CREATE INDEX events_delivery_idx ON events (tenant_id, tx_id, seq);

-- `tx_id` kan ikke settes av skriveren: utloeseren overstyrer alltid med innsettende transaksjons-ID. (INVOKER-rettigheter, ikke SECURITY DEFINER; ingen tilgang til noe annet enn raden.)
CREATE FUNCTION events_stamp_tx() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.tx_id := pg_current_xact_id();
  RETURN NEW;
END
$$;

CREATE TRIGGER events_stamp_tx_trg
  BEFORE INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION events_stamp_tx();

CREATE TABLE event_consumer_cursors (
  tenant_id        text NOT NULL REFERENCES tenants (tenant_id),
  consumer_id      text NOT NULL,
  last_tx          xid8 NOT NULL DEFAULT '0'::xid8,
  last_seq         bigint NOT NULL DEFAULT 0,
  blocked_event_id uuid,
  attempts         integer NOT NULL DEFAULT 0,
  blocked_at       timestamptz,
  last_error_class text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, consumer_id),
  CONSTRAINT event_consumer_cursors_consumer_ck CHECK (consumer_id ~ '^[a-z][a-z0-9]*([._-][a-z0-9]+)*$' AND length(consumer_id) <= 64),
  CONSTRAINT event_consumer_cursors_seq_ck CHECK (last_seq >= 0),
  CONSTRAINT event_consumer_cursors_attempts_ck CHECK (attempts >= 0),
  CONSTRAINT event_consumer_cursors_error_class_ck CHECK (last_error_class IS NULL OR last_error_class ~ '^[A-Za-z][A-Za-z0-9_.:-]{0,79}$'),
  -- Blokkert-tilstanden er alt eller ingenting: en blokkert markoer har hendelse, tidspunkt og minst ett forsoek; en fri markoer har ingen av dem.
  CONSTRAINT event_consumer_cursors_blocked_ck CHECK (
    (blocked_event_id IS NULL AND blocked_at IS NULL AND attempts = 0 AND last_error_class IS NULL)
    OR (blocked_event_id IS NOT NULL AND blocked_at IS NOT NULL AND attempts >= 1)
  )
);

ALTER TABLE event_consumer_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_consumer_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY event_consumer_cursors_tenant ON event_consumer_cursors
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));

-- Kun det tabellen trenger: ingen DELETE (en markoer fjernes aldri av runtime), aldri TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT, UPDATE ON event_consumer_cursors TO jarvis_app;
