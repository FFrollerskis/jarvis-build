-- WP-SECFIX23: (1) slettekvitteringen lagrer HVA som ble beholdt da slettingen ble utført (en gjentatt forespørsel viser det, ikke dagens liste); (2) databasen registrerer hvilken klynge og database den er, så en
-- gjenoppretting til en ny base eller klynge stopper `migrate` (og dermed api/worker) til slettingene er gjenanvendt og basen registrert på nytt (docs/DATA_ERASURE.md §8).
--
-- jarvis-class: database_registration PLATFORM
ALTER TABLE erasure_requests ADD COLUMN retained jsonb;

CREATE TABLE database_registration (
  singleton         boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  system_identifier text        NOT NULL,
  database_oid      bigint      NOT NULL,
  registered_at     timestamptz NOT NULL DEFAULT now()
);

-- Kun admin (`migrate` og `reapply-erasures`): appen skal hverken lese eller endre registreringen. Eksplisitt fra appens roller, så en tidligere `ALTER DEFAULT PRIVILEGES` aldri kan gi tilgang.
REVOKE ALL ON TABLE database_registration FROM PUBLIC;
REVOKE ALL ON TABLE database_registration FROM jarvis_app, jarvis_definer;
