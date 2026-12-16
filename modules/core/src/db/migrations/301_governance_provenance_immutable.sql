-- WP-H3 (WPH2 INFO b): proveniens-kolonnene på styringsjournalen er UFORANDERLIGE etter opprettelse.
--
-- BAKGRUNN: migrasjon 102 la fem nullbare `prov_*`-kolonner (kanal, sesjon, jobb, opphav, tidspunkt) på decision_log, scenarios, risks, goals og goal_key_results, satt i SAMME transaksjon som selve journalraden.
-- Appens rolle (`jarvis_app`) har UPDATE-rett på tabellene (status, reversering, fremdrift), og ingenting hindret en feil eller en kompromittert kodevei i å skrive om HVEM som formulerte en journalpost
-- (`owner_direct` -> `model` eller omvendt) etter at den var skrevet. Proveniensen er bare et bevis så lenge den ikke kan endres: samme resonnement som for pengekolonnene (migrasjon 101).
--
-- TILTAK (kun database, ingen ny tabell, ingen nye GRANT): en BEFORE UPDATE-trigger per tabell som gir `check_violation` (23514) med `governance_provenance_column_immutable:<tabell>.<kolonne>` når en av
-- de fem kolonnene endres - uansett rolle, så lenge triggeren er aktiv. Alle øvrige kolonner kan oppdateres som før (status, reversed_at, fremdrift, updated_at ...), og en UPDATE som setter samme verdi på nytt er tillatt.
-- Også NULL -> verdi regnes som en endring: en eldre rad (uten proveniens) bakdateres aldri, og proveniens kan ikke «legges på» en rad i etterkant. Applikasjonen skriver aldri disse kolonnene i en UPDATE (kun i INSERT).
--
-- ÆRLIG AVGRENSNING (som i 101): dette stopper utilsiktet/feilaktig endring og feilbruk fra modell-/HTTP-lagene; det er IKKE en barriere mot en app-rolle med FRI SQL (kan i prinsippet slette og sette inn raden på nytt
-- under samme id; DELETE-retten finnes for erasure) og heller ikke mot tabelleieren/superbrukeren (kan `ALTER TABLE ... DISABLE TRIGGER`) - bevisste DDL-/administratorhandlinger. Proveniens-endringer etter opprettelse
-- spores uansett i den append-only `audit_events`.
--
-- WP-SHADOW1: triggerfunksjonen bærer fast `search_path` i sin egen definisjon (pg_temp sist) og er SECURITY INVOKER.
-- Forover-only; rollback = `DROP TRIGGER <tabell>_prov_immutable ON <tabell>` + `DROP FUNCTION governance_provenance_columns_immutable()` (ingen data berøres).
-- IDEMPOTENT (fiksrunde 1, A-I4): `CREATE OR REPLACE FUNCTION` og `DROP TRIGGER IF EXISTS` rett før hver `CREATE TRIGGER`, så en gjentatt kjøring (feilsøking, gjenopprettet skjema) hverken feiler eller etterlater to triggere.

CREATE OR REPLACE FUNCTION governance_provenance_columns_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  col text;
  new_row jsonb := to_jsonb(NEW);
  old_row jsonb := to_jsonb(OLD);
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF (new_row -> col) IS DISTINCT FROM (old_row -> col) THEN
      RAISE EXCEPTION 'governance_provenance_column_immutable:%.%', TG_TABLE_NAME, col USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION governance_provenance_columns_immutable() FROM PUBLIC;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['decision_log', 'scenarios', 'risks', 'goals', 'goal_key_results'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_prov_immutable', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION governance_provenance_columns_immutable(%L, %L, %L, %L, %L)',
      t || '_prov_immutable', t, 'prov_channel', 'prov_session_id', 'prov_task_id', 'prov_origin', 'prov_recorded_at');
  END LOOP;
END
$$;
