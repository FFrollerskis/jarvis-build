import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { redactForLog, scanForSecrets } from "../src/services/secret-scan.ts";
import { classifyKey } from "../src/services/secret-scan-keys.ts";

/**
 * WP-SECFIX14: hemmelighetsord med miljø- eller versjonsledd bak (`client_secret_prod`, `password_old`) er fortsatt hemmeligheter i strukturerte nøkler og JSON-par. Verdiene er satt sammen ved kjøring.
 */
const VALUE = ["Kv7", "pQ2", "xR9", "mT4", "bN8"].join("-");
const PIN = ["48", "21"].join("");
const NAMED = "[REDACTED:named_secret]";

const TAILED: readonly string[] = [
  "client_secret_prod",
  "clientSecretProduction",
  "password_old",
  "password_new",
  "passwordPrevious",
  "access_token_backup",
  "api_secret_v2",
  "db_password_staging",
  "db_password_dev",
  "secret_test",
  "secret_2",
  "secret_v3",
  "private_key_backup_old",
  "webhook_secret_sandbox",
  "admin_passord_gammel",
  "passord_ny",
  "passord_forrige",
  "hemmelighet_reserve",
  "kodeord_neste",
  "smtp_password_local",
  "session_token_current",
  "credential_secondary",
  "jwt_secret_qa",
  "refresh_token_rotated"
];

const plain = (key: string): unknown => (scanStructuredForSecrets({ [key]: VALUE }).value as Record<string, unknown>)[key];

describe("hemmelighetsord med ledd bak", () => {
  it.each(TAILED)("%s", (key) => {
    expect(plain(key), key).toBe(NAMED);
  });

  it.each(TAILED.filter((_, i) => i % 4 === 0))("%s i lister og nøstede objekter", (key) => {
    const out = JSON.stringify(scanStructuredForSecrets({ a: [{ [key]: [VALUE, VALUE] }], b: { [key]: { inner: VALUE } } }).value);
    expect(out).not.toContain(VALUE);
  });

  it.each(TAILED.filter((_, i) => i % 3 === 0))("%s i JSON-tekst", (key) => {
    for (const text of [JSON.stringify({ [key]: VALUE }), JSON.stringify(JSON.stringify({ [key]: VALUE }))]) {
      expect(scanForSecrets(text).text).not.toContain(VALUE);
      expect(redactForLog(text)).not.toContain(VALUE);
    }
  });

  it("tall under en PIN- eller passordnøkkel med ledd bak", () => {
    for (const key of ["pin_old", "pin_ny", "password_prod"]) expect((scanStructuredForSecrets({ [key]: Number(PIN) }).value as Record<string, unknown>)[key], key).toBe(NAMED);
  });

  it("samme resultat ved gjentatt skanning", () => {
    for (const key of TAILED) {
      const once = scanStructuredForSecrets({ [key]: VALUE }).value;
      expect(scanStructuredForSecrets(once).value, key).toEqual(once);
    }
  });
});

describe("navn som ikke blir hemmeligheter av leddet bak", () => {
  it.each([
    "token_count_test",
    "page_token_next",
    "next_page_token_prod",
    "token_type_v2",
    "password_min_length_old",
    "client_secret_id",
    "secret_name_prod",
    "expires_at_old",
    "token_next",
    "auth_test",
    "pass_test",
    "auth_testing",
    "status_dev",
    "name_new",
    "environment_prod",
    "version_2",
    "key_v2",
    "is_primary",
    "backup_old"
  ])("%s", (key) => {
    expect(plain(key), key).toBe(VALUE);
    expect(classifyKey(key).secret, key).toBe(false);
  });
});

describe("tilleggsregelen fjerner aldri et funn", () => {
  it.each(TAILED)("%s har grunnklassen som før", (key) => {
    const cls = classifyKey(key);
    expect(cls.secret).toBe(true);
    expect(cls.base?.secret ?? false).toBe(false);
  });
});
