import { describe, expect, it } from "vitest";
import { classifyKey } from "../src/services/secret-scan-keys.ts";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { scanForSecrets } from "../src/services/secret-scan.ts";

/**
 * WP-SECFIX14: nøkkelnavn med ledd etter KEY (kryptering, signering, hovednøkkel, Stripe, service-role) og navn som slutter på `_KEY_ID`. Verdiene er satt sammen ved kjøring og ligner ikke noe leverandørformat.
 */
const VALUE = ["abc123", "xyz789", "QRS"].join("");

describe("fritekst: NAVN=verdi der navnet har ledd etter KEY", () => {
  it.each([
    "ENCRYPTION_KEY_V2",
    "SIGNING_KEY_BASE64",
    "MASTER_KEY_HEX",
    "STRIPE_KEY_LIVE",
    "STRIPE_RESTRICTED_KEY",
    "AWS_KEY_ID",
    "AWS_ACCESS_KEY_ID",
    "HIGGSFIELD_KEY_ID",
    "PAYMENT_KEY_CURRENT",
    "SERVICE_ROLE_KEY_OLD",
    "encryption_key",
    "encryption_key_v2",
    "signing_key",
    "signingKeyLive",
    "masterKey",
    "stripeKey",
    "stripe_live_key",
    "service_role_key",
    "serviceRoleKey",
    "aws_access_key_id",
    "accessKeyId",
    "jwt_key",
    "hmacKey",
    "webhook_key",
    "session_key"
  ])("%s", (name) => {
    for (const assign of ["=", ": ", " = ", ':"', "='"]) {
      const text = `${name}${assign}${VALUE}`;
      const r = scanForSecrets(text);
      expect(r.text, text).not.toContain(VALUE);
      expect(r.findings.length, text).toBeGreaterThan(0);
      expect(r.text.startsWith(name), text).toBe(true);
    }
  });

  // Navnene settes sammen ved kjøring, så hemmelighetsskanningen av repoet ikke leser dem som `navn = verdi`.
  it.each([["SIGNING", "KEY", "BASE64"].join("_"), ["encryption", "key", "v2"].join("_")])("%s: anførselstegnet rundt verdien står", (name) => {
    for (const q of ['"', "'", "`"]) {
      expect(scanForSecrets(`${name}: ${q}${VALUE}${q}`).text).toBe(`${name}: ${q}[REDACTED:named_secret]${q}`);
    }
  });

  it.each(["ENCRYPTION_KEY_V2", "stripe_live_key"])("%s midt i en linje og flere på samme linje", (name) => {
    const r = scanForSecrets(`export ${name}=${VALUE} && run --x ${name}=${VALUE};`);
    expect(r.text).not.toContain(VALUE);
  });

  it.each([
    `IDEMPOTENCY_KEY_MAX_BYTES=200000`,
    `OBJECT_KEY_MAX_LENGTH: 1024000`,
    `HELD_SUMMARY_KEY_PREFIX=held:summary:`,
    `OBJECT_KEY_ROOT=/var/lib/objects`,
    `REQUIRED_KEY_ACTIONS=create,update,delete`,
    `signing_key_path=/etc/jarvis/signing`,
    `master_key_rotation_date: 2026-12-24`,
    `encryption_key_length: 1048576`,
    `access_key_expires_at: 2026-12-24T10:00:00Z`,
    `stripe_keyboard_layout: nordisk-qwerty`,
    `primary_key: rad-nummer-1`,
    `idempotency_key: utsending-2026-12`,
    `cache_key=tenant:42:summary`,
    `sort_key: etternavn,fornavn`,
    `monkey=banan-banan`,
    `object_key_ref=mappe/fil.pdf`,
    `encryption_key=\${ENCRYPTION_KEY}`,
    `signing_key: <din-nokkel-her>`,
    `master_key = xxxxxxxxxxxx`
  ])("vanlig konfigurasjon og prosa er uendret: %s", (text) => {
    expect(scanForSecrets(text).text).toBe(text);
  });
});

describe("navnet redigerer hele verdien", () => {
  it("også når en annen regel har tatt begynnelsen av den", () => {
    const token = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const rest = ["tail", "abc", "123"].join("");
    const r = scanForSecrets(`signing_key=${token}:${rest}`);
    expect(r.text).toBe("signing_key=[REDACTED:aws_access_key]");
  });

  it.each(["signingKey: string", "masterKey: Buffer;", "accessKeys: string[], next", "GIT_CONFIG_KEY_0=safe.directory", 'GIT_CONFIG_KEY_1: "core.hooksPath"'])("typenavn og git-innstillinger er uendret: %s", (text) => {
    expect(scanForSecrets(text).text).toBe(text);
  });
});

describe("JSON og strukturerte felt", () => {
  it.each([
    "service_role_key",
    "serviceRoleKey",
    "SUPABASE_SERVICE_ROLE_KEY",
    "encryption_key_v2",
    "ENCRYPTION_KEY_V2",
    "signing_key_live",
    "master_key_base64",
    "stripe_key",
    "stripeKey",
    "stripe_key_test",
    "aws_access_key_id",
    "AWS_ACCESS_KEY_ID",
    "accessKeyId",
    "AWS_KEY_ID",
    "HIGGSFIELD_KEY_ID",
    "api_key_prod",
    "signing_key_private",
    "encryptionKeyV2",
    "master_key_2025",
    "jwt_key"
  ])("%s", (name) => {
    expect(classifyKey(name).secret, name).toBe(true);
    const text = `{"${name}":"${VALUE}"}`;
    expect(scanForSecrets(text).text, text).not.toContain(VALUE);
    const nested = scanStructuredForSecrets({ config: { [name]: VALUE, note: "uendret" } });
    expect(JSON.stringify(nested.value), name).not.toContain(VALUE);
    expect(JSON.stringify(nested.value)).toContain("uendret");
  });

  it.each([
    "primary_key",
    "primary_key_id",
    "sort_key",
    "cache_key_v2",
    "idempotency_key_id",
    "device_key_id",
    "public_key_id",
    "PUBLIC_KEY_ID",
    "DEVICE_KEY_ID",
    "api_key_id",
    "signing_key_id",
    "secret_key_name",
    "signing_key_ref",
    "access_key_expires_at",
    "private_key_fingerprint",
    "approver_key_fingerprint",
    "role_key",
    "object_key",
    "key_id"
  ])("%s er ikke en hemmelighet", (name) => {
    expect(classifyKey(name).secret, name).toBe(false);
  });

  it("korte verdier og tall under navn som slutter på en id røres ikke", () => {
    expect(scanForSecrets('{"aws_access_key_id":"k1"}').text).toBe('{"aws_access_key_id":"k1"}');
    expect(scanStructuredForSecrets({ aws_access_key_id: 42 }).value).toEqual({ aws_access_key_id: 42 });
  });
});

describe("ledd for miljø, versjon og kopi mellom eier og key", () => {
  const NAMES = ["signing_prod_key", "encryption_live_key", "master_dev_key", "api_prod_key", "private_test_key", "webhook_v2_key", "signingProdKey", "apiStagingKey", "stripe_live_key", "SIGNING_PROD_KEY", "service_role_live_key", "access_old_key", "hmac_backup_key"];

  it.each(NAMES)("%s", (name) => {
    expect(classifyKey(name).secret, name).toBe(true);
    for (const text of [`${name}=${VALUE}`, `${name}: "${VALUE}"`, `{"${name}":"${VALUE}"}`, `export ${name} = ${VALUE};`]) expect(scanForSecrets(text).text, text).not.toContain(VALUE);
    const nested = scanStructuredForSecrets({ config: { [name]: VALUE, note: "uendret" } });
    expect(JSON.stringify(nested.value), name).not.toContain(VALUE);
    expect(JSON.stringify(nested.value)).toContain("uendret");
  });

  it.each(["sort_prod_key", "cache_live_key", "public_test_key", "primary_key", "object_dev_key", "user_prod_key", "signing_prod_key_path", "api_live_keyboard"])("%s er ikke en hemmelighet", (name) => {
    expect(classifyKey(name).secret, name).toBe(false);
    const text = `${name}=${["mappe", "liste"].join("-")}`;
    expect(scanForSecrets(text).text, text).toBe(text);
  });
});

// Linjene settes sammen ved kjøring, så hemmelighetsskanningen av repoet ikke leser dem som `navn = verdi`.
const line = (name: string, sign: string, rest: string): string => `${name}${sign}${rest}`;

describe("kodeuttrykk og kodekonstanter er uendret", () => {
  it.each([
    line("const sessionKey", " = ", "buildSessionKey(userId);"),
    line("const accessKey", " = ", "props.accessKey;"),
    line("const signingKey", " = ", "await importKey(raw);"),
    line("encryptionKey", ": ", "process.env.ENCRYPTION_KEY!,"),
    line("  masterKey", ": ", "deriveKey(passphrase, salt),"),
    line("const sharedKey", " = ", "ecdh.computeSecret(peer);"),
    line("const serviceKey", " = ", "`svc:${tenantId}`;"),
    line("clientKey", ": ", "clientKeyFromHeaders(req),"),
    line("const webhookKey", " = ", "`webhook:${provider}`;"),
    line("bearerKey", ": ", "authorization.slice(7),"),
    line("const deployKey", " = ", "fs.readFileSync(path);"),
    line("cipherKey", " = ", "options?.cipherKey;"),
    line("licenseKey", ": ", "input.licenseKey,"),
    line("accessKey", " = ", "accessKeyFromEnv;"),
    line("const signing_key", " = ", "load_signing_key(path)"),
    line("const clientKey", " = ", 'createHmac("sha256", salted).update("Client Key").digest();'),
    line("const REVIEWED_KEY_EXPRESSIONS", ": ", "ReviewedKeyExpression[] = ["),
    line("const ADDED_KEY_QUALIFIERS", ": ", 'ReadonlySet<string> = new Set(["stripe"]);'),
    line("  private signingKey", ": ", "TestKey;"),
    line("const ENV_KEY_ID", " = ", "/^[A-Z][A-Z0-9_]{0,110}_KEY_ID$/;"),
    line("const READ_KEY_RECORD", " = ", "`(async () => {"),
    line("const STORAGE_KEY_THEME", " = ", '"theme-preference";'),
    line("CACHE_KEY_USERS", " = ", '"users:list"'),
    line("const SORT_KEY_ASC", " = ", '"created_at";'),
    line("FOREIGN_KEY_COLUMNS", ": ", '"customer_id"'),
    line("export const HELD_SUMMARY_KEY_TAG", " = ", '"situation-held-summary:";'),
    line("SHORTCUT_KEY_BINDINGS", "=", "ctrl+shift+p"),
    line("REDIS_KEY_NAMESPACE", "=", "jarvis:prod"),
    line("JWT_KEY_ISSUER", "=", "https://auth.example.test"),
    line("sessionKey", ": ", '"current-user"'),
    line("const sharedKey", " = ", '"caller-chosen-shared-key";'),
    line("JSON.stringify({ hmac_key", ": ", "body(20) })"),
    line("const signingKey", " = ", "keys[0];"),
    line("const signingKey", " = ", "this.keys[current];"),
    line("const signingKey", " = ", "keyStore[versionId].value;"),
    line("const signingKey", " = ", "keys?.[0];"),
    line("const signingKey", " = ", "keys![0];"),
    line("signing_key", " = ", 'os.environ["SIGNING_KEY"]'),
    line("const clientKey", " = ", "req.headers['x-client-key'];"),
    line("const webhookKey", " = ", 'process.env["WEBHOOK_KEY"];'),
    line("session_key", ": ", "Optional[str] = None"),
    line("session_key", ": ", "Optional[Dict[str, str]]"),
    line("access_key", ": ", "list[bytes]"),
    line("masterKey", ": ", "Uint8Array<ArrayBufferLike>;"),
    line("masterKey", ": ", "Int32Array[];"),
    line("signingKey", ": ", "Ed25519PrivateKey,"),
    line("let signing_key", " = ", "SigningKey::from_bytes(&bytes);"),
    line("let session_key", " = ", "config::SIGNING_KEY;"),
    line("let master_key", " = ", "Vec::<u8>::with_capacity(32);"),
    line("let hmac_key", " = ", "Hmac::<Sha256>::new_from_slice(k)?;"),
    line("sshKey", ": ", "~/.ssh/id_ed25519"),
    line("deploy_key", ": ", "keys/deploy.pub"),
    line("client_key", ": ", "/etc/ssl/private/client.key"),
    line("ssh_key", ": ", "./deploy/prod.pem"),
    line("signing_key", ": ", "../certs/signing")
  ])("%s", (text) => {
    expect(scanForSecrets(text).text).toBe(text);
  });

  it.each([
    line("signing_key", "=", VALUE),
    line("masterKey", ": ", `"${VALUE}"`),
    line("sessionKey", ": ", `"${VALUE}"`),
    line("STORAGE_KEY_THEME", "=", VALUE),
    line("STORAGE_KEY_THEME", " = ", `"${VALUE}"`),
    line("SIGNING_KEY_PROD", "=", "correct-horse-battery-staple"),
    line("encryptionKey", " = ", "correct-horse-battery-staple"),
    line("stripe_live_key", "=", `${VALUE};`),
    line("const accessKey", " = ", `"${VALUE}(x)";`),
    line("hmac_key", ": ", `${VALUE}.${VALUE}`),
    line("signing_key", "=", `pass[${VALUE}`),
    line("signing_key", "=", `a::${VALUE}`),
    line("signing_key", "=", `~/${VALUE}`),
    line("signing_key", "=", `./${VALUE}`),
    line("signing_key", "=", `${VALUE}.key`),
    line("signing_key", ": ", `${VALUE}[0]`),
    line("signing_key", ": ", `${VALUE}<x>`)
  ])("en bokstavelig nøkkelverdi fanges fortsatt: %s", (text) => {
    expect(scanForSecrets(text).text).not.toContain(VALUE);
    expect(scanForSecrets(text).text).not.toContain("horse-battery");
  });

  it.each([
    line("signing_key", "=", "SuperSecretPassphrase"),
    line("encryption_key", " = ", "MoonlightSonata[2"),
    line("signing_key", "=", "topp.keyhole-Moonlight")
  ])("verdi uten tilfeldige ledd fanges fortsatt: %s", (text) => {
    const value = text.slice(text.indexOf("=") + 1).trim();
    expect(scanForSecrets(text).text).not.toContain(value);
  });
});

describe("tilleggsregelen fjerner aldri et funn", () => {
  const CODE = ["4800", "00"].join("");

  it("neste JSON-par i samme tekst finnes fortsatt", () => {
    const value = ["02Xn", "NSLq"].join("");
    const text = `{"jwt_key":"abc def {"refresh_token":"${value}"}`;
    expect(scanForSecrets(text).text).not.toContain(value);
  });

  it("verdien under navnet gir fortsatt sammenheng for søskenfeltene", () => {
    for (const input of [
      { stripe_key: "PIN-koden er ", note: CODE },
      { stripe_key: { note: "PIN-koden er ", id: CODE } },
      { stripe_key: ["PIN-koden er ", CODE] },
      { list: [{ signing_key_live: "PIN-koden er ", note: CODE }] }
    ]) {
      expect(JSON.stringify(scanStructuredForSecrets(input).value), JSON.stringify(input)).not.toContain(CODE);
    }
  });

  it("alt under navnet redigeres også i lister og via toJSON", () => {
    for (const input of [{ stripe_key: [VALUE, "a"] }, { stripe_key: { toJSON: () => VALUE } }, { stripe_key: { deep: [{ text: VALUE }] } }]) {
      expect(JSON.stringify(scanStructuredForSecrets(input).value), Object.keys(input).join()).not.toContain(VALUE);
    }
  });

  it("funnene telles én gang per redigert verdi", () => {
    const akia = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    expect(scanStructuredForSecrets({ stripe_key: akia, note: "uendret" }).findings).toEqual([{ kind: "named_secret", count: 1 }]);
    expect(scanStructuredForSecrets({ stripe_key: akia }).findings).toEqual([{ kind: "named_secret", count: 1 }]);
    expect(scanStructuredForSecrets({ stripe_key: { note: VALUE } }).findings).toEqual([{ kind: "named_secret", count: 1 }]);
  });
});
