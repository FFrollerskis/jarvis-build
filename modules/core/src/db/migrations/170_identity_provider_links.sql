-- WP-MC1a (HF3 MC-1 del a, D-MC-26): KOBLINGEN mellom et identitetsbevis fra en ekstern IdP og en Jarvis-person. Forward-safe (expand-only): en ny tabell og én trigger.
-- Ingen eksisterende tabell, kolonne eller funksjon endres, og ingen ny SECURITY DEFINER-funksjon opprettes. Flagget JARVIS_OIDC er AV som standard: uten det leser og skriver ingen kode denne tabellen.
--
-- HVORFOR EN EGEN, JARVIS-EID TABELL (D-64 `HYBRID_WITH_CLEAR_AUTHORITY`): IdP-en beviser HVEM som logget inn (`issuer` + `subject`); Jarvis' egen Postgres bestemmer hva personen KAN. En IdP-rolle, -gruppe eller
-- -organisasjon er aldri authority. Koblingen eies av Jarvis, så et bytte av IdP mister ingen identitet: nye koblinger per person mot den nye utstederen, de gamle revokeres (tombstones, ingen sletting).
--
-- REGLER SOM HÅNDHEVES HER (i tillegg til tjenesten `IdentityProviderLinkService`):
--   * (issuer, subject) er GLOBALT unikt: `subject` er kun unikt sammen med sin `issuer` (OIDC Core §2), og ett bevis kan aldri peke på to personer. Revokerte rader beholdes (tombstone) og blokkerer dermed at
--     en `subject` kan koples om til en ANNEN person; samme person kan reaktiveres av tjenesten.
--   * Personen må ha medlemskap i tenanten koblingen opprettes i (komposit-FK til `person_tenants`, ON DELETE CASCADE): koblingen kan ikke gi en person innpass i en tenant hen ikke tilhører, og fjernes når
--     medlemskapet fjernes. Medlemskap (ikke koblingen) avgjør hva personen kan - koblingen avgjør kun hvem som er hvem.
--   * Bindingen (link_id, tenant, person, issuer, subject) er UFORANDERLIG etter opprettelse (trigger under); kun status/revokasjon/godkjenningsreferanse kan endres. Appen har ikke DELETE.
--   * Opprettelse skjer KUN via tjenestemetoden som krever en signert enhetsøkt og en autorisert aktør - aldri som bivirkning av innlogging.
--
-- OPPSLAGET FØR TENANT KJENNES: ved callback kjenner vi bare (issuer, subject), og FORCE RLS skjuler radene uten tenant-kontekst. Oppslaget går derfor gjennom tenant-katalogen (`jarvis_list_all_tenant_ids`, 052) og
-- ÉN RLS-skopet spørring per tenant (`IdentityProviderLinkService.resolve`): ingen ny SECURITY DEFINER-flate. En egen DEFINER-funksjon (som `jarvis_session_grant_tenant`, 053) ville krevd at `jarvis_definer` fikk
-- tilgang til en tabell fra en NY migrasjon, og skjemaklassifiseringen (MC8a) fryser `definer_access` til baseline-tabellene. Kostnaden er O(antall tenants) små spørringer per innlogging (kun etter at beviset
-- er verifisert og innloggingen er rate-begrenset); en plattform-DB-rolle (MC-5a) kan senere erstatte dette med et direkte oppslag.
--
-- Tenant-eid (ORG_OWNED, org = tenant, D-21): `tenant_id` er tenanten der koblingen ble autorisert. Klassifisering og lint: docs/runbooks/WPMC8A_SCHEMA_CLASSIFICATION.md.

-- jarvis-class: identity_provider_links ORG_OWNED
CREATE TABLE identity_provider_links (
  link_id       text PRIMARY KEY CHECK (char_length(link_id) BETWEEN 8 AND 80),
  tenant_id     text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  person_id     text NOT NULL CHECK (char_length(person_id) BETWEEN 1 AND 200),
  -- IdP-ens utsteder (eksakt streng fra konfigurasjonen) og dens `sub`. OIDC Core §2: maks 255 ASCII-tegn.
  issuer        text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 512),
  subject       text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  linked_at     timestamptz NOT NULL DEFAULT now(),
  -- Aktøren som autoriserte koblingen (person_id) og referansen til den autoriserende signerte økten (`session:<session_id>:<device_id>`) - aldri et token.
  linked_by     text NOT NULL CHECK (char_length(linked_by) BETWEEN 1 AND 200),
  approval_ref  text NOT NULL CHECK (char_length(approval_ref) BETWEEN 1 AND 200),
  revoked_at    timestamptz,
  revoked_by    text CHECK (revoked_by IS NULL OR char_length(revoked_by) BETWEEN 1 AND 200),
  revoke_reason text CHECK (revoke_reason IS NULL OR char_length(revoke_reason) BETWEEN 1 AND 200),
  CONSTRAINT identity_provider_links_subject_key UNIQUE (issuer, subject),
  CONSTRAINT identity_provider_links_membership_fkey FOREIGN KEY (person_id, tenant_id) REFERENCES person_tenants (person_id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT identity_provider_links_revocation_ck CHECK (
    (status = 'revoked' AND revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
    OR (status = 'active' AND revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL)
  )
);
CREATE INDEX identity_provider_links_tenant_idx ON identity_provider_links (tenant_id, person_id);

-- Bindingen er uforanderlig: ingen kode (heller ikke en feil i tjenesten) kan flytte en (issuer, subject) til en annen person eller tenant ved UPDATE.
CREATE FUNCTION identity_provider_links_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.link_id IS DISTINCT FROM OLD.link_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.issuer IS DISTINCT FROM OLD.issuer OR NEW.subject IS DISTINCT FROM OLD.subject THEN
    RAISE EXCEPTION 'identity_provider_links: bindingen (link, tenant, person, issuer, subject) er uforanderlig' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER identity_provider_links_immutable_binding
  BEFORE UPDATE ON identity_provider_links
  FOR EACH ROW EXECUTE FUNCTION identity_provider_links_guard();

ALTER TABLE identity_provider_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_provider_links FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_provider_links_tenant ON identity_provider_links
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Minste rettigheter: lese, opprette og oppdatere status (revokering/reaktivering). ALDRI DELETE (tombstones), TRUNCATE, REFERENCES eller TRIGGER.
GRANT SELECT, INSERT, UPDATE ON identity_provider_links TO jarvis_app;
