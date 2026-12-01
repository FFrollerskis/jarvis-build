-- WP-MC2 (HF3 MC-2, D3 steg 2): BAKFYLLING av organisasjonsprofiler. REN DATA (ingen DDL), IDEMPOTENT og bevisst re-kjørbar: `OrgProfileBackfill` (modules/core) kjører akkurat denne filen på nytt for tenants som ble opprettet av eldre
-- kode (flagg AV) etter at migrasjonen ble anvendt. En kjøring nummer to og tre endrer INGENTING (testet med full øyeblikksbilde-likhet).
--
-- Regler:
--  - ÉN profil per `kind = 'business'`-tenant som ikke har en. Eierens PERSONLIGE tenant(er) får aldri en juridisk organisasjon: en personlig tenant er ikke et selskap (HF3 §2), og kjøringen behandler en tenant uten profil som
--    «ikke org-styrt» (aktiv, ingen livssyklus-sperre) - ingenting krever en profil for den.
--  - Alle eksisterende business-tenants er `owner_controlled`: før MC-2 kunne kun eieren opprette dem (provisjonering gjorde alltid eieren til eier), så ingen ekstern juridisk tenant finnes.
--  - Eier settes KUN når nøyaktig én aktiv `owner`-rolle finnes i tenanten (min() over én rad); to eiere eller ingen gir NULL (uavklart: eieren avklarer, bakfyllingen gjetter aldri). En satt eier overskrives ALDRI.
--  - Medlemskap: status `active`, epoke 1 og typede roller er allerede satt av kolonnestandardene og av 160; denne filen rører ikke `person_tenants`.
--  - Én «historikk starter her»-hendelse per profil (til-tilstand = dagens tilstand). Dette er IKKE en rekonstruksjon av tidligere overganger.

INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state, owner_person_id, created_at)
SELECT 'org-' || t.tenant_id,
       t.tenant_id,
       t.name,
       'owner_controlled',
       'active',
       (SELECT CASE WHEN count(*) = 1 THEN min(pt.person_id) END
          FROM person_tenants pt
         WHERE pt.tenant_id = t.tenant_id AND pt.role = 'owner' AND pt.status = 'active'),
       t.created_at
  FROM tenants t
 WHERE t.kind = 'business'
   AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.tenant_id = t.tenant_id)
ON CONFLICT DO NOTHING;

UPDATE organizations o
   SET owner_person_id = x.person_id
  FROM (
    SELECT tenant_id, min(person_id) AS person_id
      FROM person_tenants
     WHERE role = 'owner' AND status = 'active'
     GROUP BY tenant_id
    HAVING count(*) = 1
  ) x
 WHERE o.tenant_id = x.tenant_id
   AND o.owner_person_id IS NULL;

INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason, txid)
SELECT 'orgev-backfill-' || o.tenant_id,
       o.tenant_id,
       NULL,
       o.lifecycle_state,
       'migration',
       NULL,
       'bakfylt ved migrasjon 161: historikk fra før livssyklussporingen finnes ikke; dette er dagens tilstand',
       0
  FROM organizations o
 WHERE NOT EXISTS (SELECT 1 FROM org_lifecycle_events e WHERE e.tenant_id = o.tenant_id);
