-- WP-UA2a (UA-2 kunnskapsinntak, del a): synk-tilstand for kunnskapskilder og kildeversjon per dokument.
--
-- HVORFOR: dagens synk leser HELE kilden på nytt hver runde (alle filer i Drive, alle vedlegg i postkassen). Det koster API-kvote (Drive-begrenseren slipper bare 20 lesinger per minutt), modellkall (OCR og vision per vedlegg)
-- og tid, og en avbrutt e-postkjøring begynner helt forfra. Denne migrasjonen gir to små byggesteiner, begge expand-only (ingenting fylles inn, ingenting omskrives, ingen eksisterende kolonne endres):
--  1. `knowledge_sync_state`: én rad per (tenant, rom, kildetype, kildeinstans, tilstandstype, nøkkel) - en listingmarkør (`listing_cursor`), kildens målepunkt og siste fulle gjennomgang (`listing_watermark`) og en
--     inntakssjekkpunkt (`ingest_checkpoint`). `generation` er en optimistisk tellelås: to samtidige synker av samme kilde kan ALDRI begge flytte markøren (den ene taper og rulles tilbake).
--  2. `knowledge_documents.source_version`: kildens egen versjonsmarkør for innholdet som ligger lagret (f.eks. Drive sin endringstid og størrelse, eller størrelse og endringstid for en fil). Brukes KUN til å hoppe over å lese et uendret
--     dokument på nytt; aldri som bevis på noe annet, og aldri i stedet for innholds-hashen.
--
-- KLASSIFISERING (MC-8a): `knowledge_sync_state` er ORG_OWNED (samme klasse som `knowledge_documents`: en kildeinstans-id kan bære en konto-etikett). Tenant- og rom-avgrensningen håndheves i databasen: fire tenant-policyer
-- (SELECT/INSERT/UPDATE/DELETE, med WITH CHECK der det trengs) og en RESTRICTIVE rom-policy som AND-es med dem, slik at en rad i et rom runtimen ikke har fått i konteksten verken kan leses, skrives, flyttes eller slettes - heller ikke med falsk
-- `tenant_id`/`memory_space_id` i raden.
--
-- PERSONVERN: ingen dokumentinnhold, ingen tittel, ingen filnavn, ingen e-postadresser. `cursor_value` er en ugjennomsiktig markør kilden selv hentet ut (en sidetoken, aldri en legitimasjon; koden skanner den for hemmeligheter
-- og nekter å lagre noe som ligner en) og er begrenset til 2048 tegn; den vises aldri i logg, svar eller lesemodeller. `invalid_reason` er en kort kode (små bokstaver og understrek), aldri en feilmelding. `source_version` er
-- begrenset til 256 tegn og bærer kun tidsstempel/størrelse/identifikator-markører fra kilden.
--
-- SLETTING: raden følger kilden og tenanten. Erasure (`modules/erasure/src/plan.ts`) sletter tilstanden sammen med dokumentene for tenant, minneområde og kildeinstans (`d395-erasure-coverage` og egen test).
--
-- Tilbakerulling: koden bak `JARVIS_KNOWLEDGE_SYNC_STATE` (AV som standard) leser og skriver verken tabellen eller kolonnen når flagget er AV. Skjemaet står urørt (forover-only; migratoren har ingen ned-migrasjoner).

-- jarvis-class: knowledge_sync_state ORG_OWNED

CREATE TABLE knowledge_sync_state (
  tenant_id          text        NOT NULL REFERENCES tenants (tenant_id),
  memory_space_id    text        NOT NULL,
  source_type        text        NOT NULL,
  source_instance_id text        NOT NULL,
  state_kind         text        NOT NULL,
  state_key          text        NOT NULL DEFAULT '',
  -- Ugjennomsiktig markør fra kilden (aldri tolket her). NULL for `listing_watermark`.
  cursor_value       text,
  -- Siste vellykkede synk (listing fullført og skrevet) for denne tilstanden.
  watermark_at       timestamptz,
  -- Siste FULLE gjennomgang: komplett listing med fullt innhold lest (ingen hopp over uendret, ingen delta). Styrer den tvungne fullsynken.
  full_listing_at    timestamptz,
  -- Optimistisk tellelås: starter på 1 ved første skriving og øker med 1 per skriving (commit eller invalidering).
  generation         integer     NOT NULL DEFAULT 0,
  invalidated_at     timestamptz,
  invalid_reason     text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_sync_state_identity_key UNIQUE (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, state_key),
  CONSTRAINT knowledge_sync_state_space_ck CHECK (memory_space_id IN ('personal', 'business', 'project', 'health', 'home', 'guest', 'shared')),
  CONSTRAINT knowledge_sync_state_kind_ck CHECK (state_kind IN ('listing_cursor', 'listing_watermark', 'ingest_checkpoint')),
  -- En kildeinstans-id kan bære en filsti eller en konto-etikett: opptil 1024 tegn (kildetype opptil 128). Synk-tjenesten (`prepareState`) sjekker de samme grensene FØR noe skrives: en lengre id gir `sync_state: "unavailable"`, aldri en rå databasefeil.
  CONSTRAINT knowledge_sync_state_source_ck CHECK (length(source_type) BETWEEN 1 AND 128 AND length(source_instance_id) BETWEEN 1 AND 1024),
  CONSTRAINT knowledge_sync_state_key_ck CHECK (length(state_key) <= 128),
  CONSTRAINT knowledge_sync_state_cursor_ck CHECK (cursor_value IS NULL OR length(cursor_value) <= 2048),
  -- Målepunktet (`listing_watermark`) bærer aldri en ugjennomsiktig markør: lesemodellen for ferskhet (`freshness`) er innholdsfri ved konstruksjon.
  CONSTRAINT knowledge_sync_state_watermark_cursor_ck CHECK (state_kind <> 'listing_watermark' OR cursor_value IS NULL),
  CONSTRAINT knowledge_sync_state_generation_ck CHECK (generation >= 0),
  CONSTRAINT knowledge_sync_state_reason_ck CHECK (invalid_reason IS NULL OR invalid_reason ~ '^[a-z][a-z0-9_]{0,47}$'),
  CONSTRAINT knowledge_sync_state_invalid_pair_ck CHECK ((invalidated_at IS NULL) = (invalid_reason IS NULL))
);

ALTER TABLE knowledge_sync_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_sync_state FORCE ROW LEVEL SECURITY;

-- Tenant-policyene (PERMISSIVE): én per kommando. INSERT har kun WITH CHECK, UPDATE har både USING og WITH CHECK (en rad kan ikke flyttes til en annen tenant), SELECT og DELETE har kun USING.
CREATE POLICY knowledge_sync_state_tenant_select ON knowledge_sync_state FOR SELECT
  USING (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY knowledge_sync_state_tenant_insert ON knowledge_sync_state FOR INSERT
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY knowledge_sync_state_tenant_update ON knowledge_sync_state FOR UPDATE
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
CREATE POLICY knowledge_sync_state_tenant_delete ON knowledge_sync_state FOR DELETE
  USING (tenant_id = current_setting('jarvis.tenant_id', true));

-- Rom-policyen (RESTRICTIVE, alle kommandoer): AND-es med tenant-policyene. Uten gyldig romkontekst (`jarvis.memory_spaces`) er standarden «nekt», og en rad kan heller ikke flyttes til et rom utenfor konteksten.
CREATE POLICY knowledge_sync_state_space ON knowledge_sync_state AS RESTRICTIVE
  USING (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')))
  WITH CHECK (memory_space_id = ANY (string_to_array(current_setting('jarvis.memory_spaces', true), ',')));

-- DELETE trengs av erasure (kildeinstans/rom/tenant). Invalideringen er `INSERT ... ON CONFLICT DO UPDATE` og trenger ikke DELETE; en manuell nullstilling av én kilde gjøres av administratoren (se runbooken). Aldri TRUNCATE/REFERENCES/TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge_sync_state TO jarvis_app;

-- Kildens versjonsmarkør for innholdet som ligger lagret (NULL = ikke kjent: neste synk leser innholdet fullt). Ingen etterfylling (expand-only): eksisterende dokumenter får en versjon første gang de leses fullt med flagget PÅ.
ALTER TABLE knowledge_documents ADD COLUMN source_version text
  CONSTRAINT knowledge_documents_source_version_ck CHECK (source_version IS NULL OR length(source_version) <= 256);
