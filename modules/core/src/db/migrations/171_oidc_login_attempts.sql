-- WP-MC1a (HF3 MC-1 del a): attempt-lager for OIDC-innlogging (authorization code + PKCE). Forward-safe (expand-only): en ny tabell. Flagget JARVIS_OIDC er AV som standard: uten det skrives ingen rad hit.
--
-- HVORFOR DB OG IKKE EN SIGNERT/KRYPTERT COOKIE ("stateless"): kravene er ENKELTBRUK, kort TTL og binding til nettleseren. En stateless state kan ikke gi varig enkeltbruk (forbruket overlever ikke en omstart),
-- og den legger `code_verifier` og `nonce` hos klienten (kryptert, men da trengs en nøkkel å forvalte og rotere). Her ligger alt server-side: nettleseren holder kun en tilfeldig binding-hemmelighet (cookie),
-- IdP-en får kun `state`, og et forsøk forbrukes atomisk (`UPDATE ... WHERE consumed_at IS NULL RETURNING`) - samme mønster som innrullingsbillettene (053).
--
-- TENANT: et forsøk starter FØR noen person eller tenant er kjent. Raden eies derfor av den konfigurerte login-/revisjonstenanten (`JARVIS_OIDC_AUDIT_TENANT_ID`, standard eierens tenant): den samme som mottar revisjonsradene for
-- mislykkede innloggingsforsøk (Platform audit-domenet har ingen egen tenant ennå, MC-13). Tabellen er ORG_OWNED med standard RLS, og trenger dermed ingen SECURITY DEFINER-flate.
--
-- Innholdet er kortlivet og ikke autoritativt: `code_verifier` er verdiløs uten koden som IdP-en bare gir til nettleseren, raden slettes ved opprydding (utløpt i over en time), og ingen kode leser den utenfor
-- `OidcAttemptStore`. `state_hash`/`binding_hash` er SHA-256 (hex) av hemmelighetene - selve hemmelighetene lagres aldri. Klassifisering og lint: docs/runbooks/WPMC8A_SCHEMA_CLASSIFICATION.md.

-- jarvis-class: oidc_login_attempts ORG_OWNED
CREATE TABLE oidc_login_attempts (
  attempt_id    text PRIMARY KEY CHECK (char_length(attempt_id) BETWEEN 16 AND 80),
  tenant_id     text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  state_hash    text NOT NULL CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  binding_hash  text NOT NULL CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
  issuer        text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 512),
  nonce         text NOT NULL CHECK (char_length(nonce) BETWEEN 16 AND 256),
  code_verifier text NOT NULL CHECK (char_length(code_verifier) BETWEEN 43 AND 128),
  redirect_uri  text NOT NULL CHECK (char_length(redirect_uri) BETWEEN 1 AND 2048),
  -- Når adapteren genererte forsøket (API-prosessens klokke): id_token-valideringen krever at tokenet er utstedt etter dette (toleranse), så den må være samme klokke som `iat`/`exp` sammenlignes mot.
  started_at    timestamptz NOT NULL,
  -- Opprettelse, utløp og forbruk bruker DATABASENS klokke (`now()`): ett tidsgrunnlag for TTL-en.
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  consumed_at   timestamptz,
  CONSTRAINT oidc_login_attempts_state_key UNIQUE (tenant_id, state_hash),
  CONSTRAINT oidc_login_attempts_ttl_ck CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes')
);
CREATE INDEX oidc_login_attempts_tenant_idx ON oidc_login_attempts (tenant_id, expires_at);

ALTER TABLE oidc_login_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE oidc_login_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY oidc_login_attempts_tenant ON oidc_login_attempts
  USING (tenant_id = current_setting('jarvis.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('jarvis.tenant_id', true));
-- Lese, opprette, forbruke (UPDATE) og rydde utløpte forsøk (DELETE). ALDRI TRUNCATE, REFERENCES eller TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON oidc_login_attempts TO jarvis_app;
