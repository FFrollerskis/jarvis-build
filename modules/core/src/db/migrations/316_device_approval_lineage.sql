-- WP-SECFIX20: hvilken enhet godkjente en ny enhet.
--
-- Additivt (expand-only, ingen bryter). `approved_by_device_id` er enheten som signerte beviset da raden ble opprettet med `device_proof` («legg til enhet fra denne»). Kolonnen settes KUN av serveren ved innsettingen
-- (`DeviceService.registerDeviceOn`); en ny eierbillett eller betrodd provisjonering av enheten setter den tilbake til NULL (eieren har godkjent den på nytt). Tilbakekalles en enhet, tilbakekalles også, transitivt og i samme
-- transaksjon, enhetene den har godkjent (`DeviceService.revokeDeviceWithDependentsOn`).
--  - Sammensatt fremmednøkkel (tenant, enhet) mot den eksisterende unike indeksen (samme mønster som 064 og 163). At godkjenneren tilhører SAMME person, håndheves av en trigger. Med vilje INGEN ny unik indeks over
--    (tenant, person, enhet): indeksraden blir større enn de eksisterende, og en eldre rad med svært lang id (under det de gamle indeksene tar) ville da stoppet migrasjonen.
--  - En enhet kan ikke godkjenne seg selv.
--  - NULL for alle eldre rader (herkomsten avledes ikke her; `device.enrolled` i revisjonen har `authorizing_device_id` for nyere innrullinger, se runbooken WPSECFIX20).
-- Rollback: kolonnen er additiv; eldre api-kode ignorerer den og tilbakekaller da bare den navngitte enheten, som før. Forover-kun, som alle migrasjoner.

ALTER TABLE devices
  ADD COLUMN approved_by_device_id text;

ALTER TABLE devices
  ADD CONSTRAINT devices_approver_fk FOREIGN KEY (tenant_id, approved_by_device_id) REFERENCES devices (tenant_id, device_id),
  ADD CONSTRAINT devices_approver_not_self_ck CHECK (approved_by_device_id IS DISTINCT FROM device_id);

-- Låst `search_path` i funksjonens egen header (WP-SHADOW1): `devices` slås aldri opp via en midlertidig tabell.
CREATE FUNCTION jarvis_devices_approver_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.approved_by_device_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM devices WHERE tenant_id = NEW.tenant_id AND device_id = NEW.approved_by_device_id AND person_id = NEW.person_id) THEN
    RAISE EXCEPTION 'device_approver_not_same_person' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER devices_approver_guard BEFORE INSERT OR UPDATE OF approved_by_device_id, person_id, tenant_id ON devices
  FOR EACH ROW EXECUTE FUNCTION jarvis_devices_approver_guard();

-- Tilbakekallingen slår opp etterkommere: nesten ingen rader har en godkjenner.
CREATE INDEX devices_approved_by_idx ON devices (tenant_id, approved_by_device_id) WHERE approved_by_device_id IS NOT NULL;

COMMENT ON COLUMN devices.approved_by_device_id IS 'WP-SECFIX20: enheten som godkjente denne med et enhetsbevis (NULL = eierbillett, server-provisjonering eller eldre rad). Tilbakekalles den, tilbakekalles denne også.';
